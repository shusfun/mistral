package app

import (
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	breakerInitialCooldown = 5 * time.Second
	breakerMaxCooldown     = 5 * time.Minute
	breakerProbeLease      = 90 * time.Second
)

type RouteHealth struct {
	State            string     `json:"state"` // "ok" | "cooldown" | "half_open" | "failed" | "disabled"
	Until            *time.Time `json:"until,omitempty"`
	LastError        string     `json:"last_error,omitempty"`
	LastErrorDetail  string     `json:"last_error_detail,omitempty"`
	ConcurrencyLimit int        `json:"concurrency_limit,omitempty"`
	Waiting          int        `json:"waiting,omitempty"`
}

type routeBreaker struct {
	state           string // "ok" | "cooldown" | "failed"
	failures        int
	until           time.Time
	probing         bool
	probeUntil      time.Time
	lastError       string
	lastErrorDetail string
}

type breakerRegistry struct {
	mu       sync.Mutex
	now      func() time.Time
	breakers map[string]*routeBreaker
}

func newBreakerRegistry() *breakerRegistry {
	return &breakerRegistry{
		now:      time.Now,
		breakers: make(map[string]*routeBreaker),
	}
}

func (r *breakerRegistry) nowTime() time.Time {
	if r != nil && r.now != nil {
		return r.now().UTC()
	}
	return time.Now().UTC()
}

func (r *breakerRegistry) getLocked(routeID string) *routeBreaker {
	if r.breakers == nil {
		r.breakers = make(map[string]*routeBreaker)
	}
	b := r.breakers[routeID]
	if b == nil {
		b = &routeBreaker{state: "ok"}
		r.breakers[routeID] = b
	}
	return b
}

// allow reports whether a route may accept a request now.
// In half-open state (cooldown elapsed), exactly one probe request is admitted
// until it completes or its lease expires.
func (r *breakerRegistry) allow(routeID string) (ok bool, isProbe bool) {
	now := r.nowTime()
	r.mu.Lock()
	defer r.mu.Unlock()
	b := r.getLocked(routeID)
	switch b.state {
	case "failed":
		return false, false
	case "cooldown":
		if now.Before(b.until) {
			return false, false
		}
		if b.probing && now.Before(b.probeUntil) {
			return false, false
		}
		b.probing = true
		b.probeUntil = now.Add(breakerProbeLease)
		return true, true
	default:
		return true, false
	}
}

func (r *breakerRegistry) recordSuccess(routeID string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	b := r.getLocked(routeID)
	b.state = "ok"
	b.failures = 0
	b.until = time.Time{}
	b.probing = false
	b.probeUntil = time.Time{}
	b.lastError = ""
	b.lastErrorDetail = ""
}

func (r *breakerRegistry) recordTransient(routeID, errMsg string, retryAfter time.Duration) {
	r.recordTransientDetail(routeID, errMsg, "", retryAfter)
}

func (r *breakerRegistry) recordTransientDetail(routeID, errMsg, detail string, retryAfter time.Duration) {
	now := r.nowTime()
	r.mu.Lock()
	defer r.mu.Unlock()
	b := r.getLocked(routeID)
	// Avoid downgrading a permanent failure from an in-flight transient error.
	if b.state == "failed" {
		return
	}
	inActiveCooldown := b.state == "cooldown" && now.Before(b.until)
	b.state = "cooldown"
	b.probing = false
	b.probeUntil = time.Time{}
	b.lastError = errMsg
	if detail != "" || !inActiveCooldown {
		b.lastErrorDetail = detail
	}
	if retryAfter > 0 {
		// Honor Retry-After as-is without capping (ADR 0010).
		b.until = now.Add(retryAfter)
		if !inActiveCooldown {
			b.failures++
		}
		return
	}
	// Concurrent failures within the same cooldown window count as a single backoff step.
	if inActiveCooldown {
		return
	}
	b.failures++
	cooldown := breakerInitialCooldown
	for i := 1; i < b.failures; i++ {
		cooldown *= 2
		if cooldown >= breakerMaxCooldown {
			cooldown = breakerMaxCooldown
			break
		}
	}
	b.until = now.Add(cooldown)
}

func (r *breakerRegistry) recordPermanent(routeID, errMsg string) {
	r.recordPermanentDetail(routeID, errMsg, "")
}

func (r *breakerRegistry) recordPermanentDetail(routeID, errMsg, detail string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	b := r.getLocked(routeID)
	b.state = "failed"
	b.probing = false
	b.probeUntil = time.Time{}
	b.until = time.Time{}
	b.lastError = errMsg
	b.lastErrorDetail = detail
}

func (r *breakerRegistry) reset(routeID string) {
	r.recordSuccess(routeID)
}

func (r *breakerRegistry) remove(routeID string) {
	r.mu.Lock()
	delete(r.breakers, routeID)
	r.mu.Unlock()
}

func (r *breakerRegistry) releaseProbe(routeID string) {
	r.mu.Lock()
	if b := r.breakers[routeID]; b != nil && b.probing {
		b.probing = false
		b.probeUntil = time.Time{}
	}
	r.mu.Unlock()
}

func (r *breakerRegistry) cooldownUntil(routeID string) time.Time {
	now := r.nowTime()
	r.mu.Lock()
	defer r.mu.Unlock()
	b := r.breakers[routeID]
	if b == nil || b.state != "cooldown" || !now.Before(b.until) {
		return time.Time{}
	}
	return b.until
}

func (r *breakerRegistry) snapshot(routeID string, enabled bool) RouteHealth {
	if !enabled {
		return RouteHealth{State: "disabled"}
	}
	now := r.nowTime()
	r.mu.Lock()
	defer r.mu.Unlock()
	b := r.breakers[routeID]
	if b == nil || b.state == "" || b.state == "ok" {
		return RouteHealth{State: "ok"}
	}
	if b.state == "cooldown" {
		if !now.Before(b.until) {
			// Cooldown elapsed; ready for a single half-open probe.
			return RouteHealth{State: "half_open", LastError: b.lastError, LastErrorDetail: b.lastErrorDetail}
		}
		u := b.until
		return RouteHealth{State: "cooldown", Until: &u, LastError: b.lastError, LastErrorDetail: b.lastErrorDetail}
	}
	return RouteHealth{State: b.state, LastError: b.lastError, LastErrorDetail: b.lastErrorDetail}
}

func parseRetryAfter(val string, now time.Time) time.Duration {
	trimmed := strings.TrimSpace(val)
	if trimmed == "" {
		return 0
	}
	if secs, err := strconv.Atoi(trimmed); err == nil {
		if secs > 0 {
			return time.Duration(secs) * time.Second
		}
		return 0
	}
	if t, err := http.ParseTime(trimmed); err == nil {
		if d := t.Sub(now); d > 0 {
			return d
		}
	}
	return 0
}
