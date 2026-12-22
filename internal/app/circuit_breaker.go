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
)

type RouteHealth struct {
	State     string     `json:"state"` // "ok" | "cooldown" | "failed" | "disabled"
	Until     *time.Time `json:"until,omitempty"`
	LastError string     `json:"last_error,omitempty"`
}

type routeBreaker struct {
	state     string // "ok" | "cooldown" | "failed"
	failures  int
	until     time.Time
	probing   bool
	lastError string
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
// In half-open state (cooldown elapsed), exactly one probe request is admitted.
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
		if b.probing {
			return false, false
		}
		b.probing = true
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
	b.lastError = ""
}

func (r *breakerRegistry) recordTransient(routeID, errMsg string, retryAfter time.Duration) {
	now := r.nowTime()
	r.mu.Lock()
	defer r.mu.Unlock()
	b := r.getLocked(routeID)
	b.state = "cooldown"
	b.failures++
	b.probing = false
	b.lastError = errMsg
	cooldown := retryAfter
	if cooldown <= 0 {
		cooldown = breakerInitialCooldown
		for i := 1; i < b.failures; i++ {
			cooldown *= 2
			if cooldown >= breakerMaxCooldown {
				cooldown = breakerMaxCooldown
				break
			}
		}
	}
	b.until = now.Add(cooldown)
}

func (r *breakerRegistry) recordPermanent(routeID, errMsg string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	b := r.getLocked(routeID)
	b.state = "failed"
	b.probing = false
	b.until = time.Time{}
	b.lastError = errMsg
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
	}
	r.mu.Unlock()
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
			return RouteHealth{State: "cooldown", LastError: b.lastError}
		}
		u := b.until
		return RouteHealth{State: "cooldown", Until: &u, LastError: b.lastError}
	}
	return RouteHealth{State: b.state, LastError: b.lastError}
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
