package app

import (
	"context"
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
	State              string     `json:"state"` // "ok" | "cooldown" | "half_open" | "failed" | "disabled"
	Until              *time.Time `json:"until,omitempty"`
	LastError          string     `json:"last_error,omitempty"`
	LastErrorDetail    string     `json:"last_error_detail,omitempty"`
	ConcurrencyLimit   int        `json:"concurrency_limit,omitempty"`
	Active             int        `json:"active,omitempty"`
	Waiting            int        `json:"waiting,omitempty"`
	SuccessStreak      int        `json:"success_streak,omitempty"`
	Failures           int        `json:"failures,omitempty"`
	Probing            bool       `json:"probing,omitempty"`
	LimitCooldownUntil string     `json:"limit_cooldown_until,omitempty"`
	LastLatencyMs      int64      `json:"last_latency_ms,omitempty"`
	LastSuccessAt      string     `json:"last_success_at,omitempty"`
}

type routeBreaker struct {
	state           string // "ok" | "cooldown" | "failed"
	failures        int
	until           time.Time
	probing         bool
	probeUntil      time.Time
	lastError       string
	lastErrorDetail string
	lastLatencyMs   int64
	lastSuccessAt   time.Time
}

type breakerRegistry struct {
	mu           sync.Mutex
	now          func() time.Time
	breakers     map[string]*routeBreaker
	probeWaiters map[string]chan struct{}
	onChange     func(urgent bool)
}

func (r *breakerRegistry) wakeProbeWaitersLocked(routeID string) {
	if r.probeWaiters == nil {
		return
	}
	if ch := r.probeWaiters[routeID]; ch != nil {
		delete(r.probeWaiters, routeID)
		close(ch)
	}
}

func (r *breakerRegistry) notify(urgent bool) {
	if r == nil {
		return
	}
	r.mu.Lock()
	cb := r.onChange
	r.mu.Unlock()
	if cb != nil {
		cb(urgent)
	}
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
	b := r.getLocked(routeID)
	changed := false
	switch b.state {
	case "failed":
		r.mu.Unlock()
		return false, false
	case "cooldown":
		if now.Before(b.until) {
			r.mu.Unlock()
			return false, false
		}
		if b.probing && now.Before(b.probeUntil) {
			r.mu.Unlock()
			return false, false
		}
		b.probing = true
		b.probeUntil = now.Add(breakerProbeLease)
		changed = true
		r.mu.Unlock()
		if changed {
			r.notify(true)
		}
		return true, true
	default:
		r.mu.Unlock()
		return true, false
	}
}

func (r *breakerRegistry) isRouteAvailableNow(routeID string) bool {
	now := r.nowTime()
	r.mu.Lock()
	defer r.mu.Unlock()
	b := r.breakers[routeID]
	if b == nil || b.state == "" || b.state == "ok" {
		return true
	}
	if b.state == "failed" {
		return false
	}
	if b.state == "cooldown" {
		return !now.Before(b.until)
	}
	return true
}

func (r *breakerRegistry) isProbing(routeID string) bool {
	now := r.nowTime()
	r.mu.Lock()
	defer r.mu.Unlock()
	b := r.breakers[routeID]
	return b != nil && b.state == "cooldown" && !now.Before(b.until) && b.probing && now.Before(b.probeUntil)
}

func (r *breakerRegistry) allowOrWaitProbe(ctx context.Context, routeID string) (ok bool, isProbe bool) {
	for {
		ok, isProbe = r.allow(routeID)
		if ok {
			return true, isProbe
		}
		if ctx == nil {
			return false, false
		}
		now := r.nowTime()
		r.mu.Lock()
		b := r.breakers[routeID]
		probingNow := b != nil && b.state == "cooldown" && !now.Before(b.until) && b.probing && now.Before(b.probeUntil)
		if !probingNow {
			r.mu.Unlock()
			return false, false
		}
		if r.probeWaiters == nil {
			r.probeWaiters = make(map[string]chan struct{})
		}
		ch := r.probeWaiters[routeID]
		if ch == nil {
			ch = make(chan struct{})
			r.probeWaiters[routeID] = ch
		}
		r.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			return false, false
		}
	}
}

func (r *breakerRegistry) recordSuccess(routeID string) {
	r.recordSuccessWithLatency(routeID, 0, false)
}

func (r *breakerRegistry) recordSuccessLatency(routeID string, latency time.Duration) {
	r.recordSuccessWithLatency(routeID, latency, true)
}

func (r *breakerRegistry) recordSuccessWithLatency(routeID string, latency time.Duration, hasLatency bool) {
	now := r.nowTime()
	ms := latency.Milliseconds()
	if ms < 0 {
		ms = 0
	}
	r.mu.Lock()
	b := r.getLocked(routeID)
	changed := b.state != "ok" || b.failures != 0 || !b.until.IsZero() || b.probing || !b.probeUntil.IsZero() || b.lastError != "" || b.lastErrorDetail != ""
	b.state = "ok"
	b.failures = 0
	b.until = time.Time{}
	b.probing = false
	b.probeUntil = time.Time{}
	b.lastError = ""
	b.lastErrorDetail = ""
	if hasLatency {
		b.lastLatencyMs = ms
		b.lastSuccessAt = now
	}
	r.wakeProbeWaitersLocked(routeID)
	r.mu.Unlock()
	if changed {
		r.notify(true)
	}
}

func (r *breakerRegistry) attachLastSuccess(routeID string, h RouteHealth) RouteHealth {
	r.mu.Lock()
	b := r.breakers[routeID]
	if b != nil {
		h.LastLatencyMs = b.lastLatencyMs
		if !b.lastSuccessAt.IsZero() {
			h.LastSuccessAt = b.lastSuccessAt.UTC().Format(time.RFC3339)
		}
	}
	r.mu.Unlock()
	return h
}

func (r *breakerRegistry) recordTransient(routeID, errMsg string, retryAfter time.Duration) {
	r.recordTransientDetail(routeID, errMsg, "", retryAfter)
}

func (r *breakerRegistry) recordTransientDetail(routeID, errMsg, detail string, retryAfter time.Duration) {
	now := r.nowTime()
	r.mu.Lock()
	b := r.getLocked(routeID)
	// Avoid downgrading a permanent failure from an in-flight transient error.
	if b.state == "failed" {
		r.mu.Unlock()
		return
	}
	prevState, prevFailures, prevUntil, prevProbing, prevErr, prevDetail := b.state, b.failures, b.until, b.probing, b.lastError, b.lastErrorDetail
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
	} else if !inActiveCooldown {
		// Concurrent failures within the same cooldown window count as a single backoff step.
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
	changed := b.state != prevState || b.failures != prevFailures || !b.until.Equal(prevUntil) || b.probing != prevProbing || b.lastError != prevErr || b.lastErrorDetail != prevDetail
	r.wakeProbeWaitersLocked(routeID)
	r.mu.Unlock()
	if changed {
		r.notify(true)
	}
}

func (r *breakerRegistry) recordPermanent(routeID, errMsg string) {
	r.recordPermanentDetail(routeID, errMsg, "")
}

func (r *breakerRegistry) recordPermanentDetail(routeID, errMsg, detail string) {
	r.mu.Lock()
	b := r.getLocked(routeID)
	changed := b.state != "failed" || b.probing || !b.until.IsZero() || b.lastError != errMsg || b.lastErrorDetail != detail
	b.state = "failed"
	b.probing = false
	b.probeUntil = time.Time{}
	b.until = time.Time{}
	b.lastError = errMsg
	b.lastErrorDetail = detail
	r.wakeProbeWaitersLocked(routeID)
	r.mu.Unlock()
	if changed {
		r.notify(true)
	}
}

func (r *breakerRegistry) reset(routeID string) {
	r.recordSuccess(routeID)
}

func (r *breakerRegistry) remove(routeID string) {
	r.mu.Lock()
	_, existed := r.breakers[routeID]
	delete(r.breakers, routeID)
	r.wakeProbeWaitersLocked(routeID)
	r.mu.Unlock()
	if existed {
		r.notify(true)
	}
}

func (r *breakerRegistry) releaseProbe(routeID string) {
	r.mu.Lock()
	changed := false
	if b := r.breakers[routeID]; b != nil && b.probing {
		b.probing = false
		b.probeUntil = time.Time{}
		changed = true
	}
	r.wakeProbeWaitersLocked(routeID)
	r.mu.Unlock()
	if changed {
		r.notify(true)
	}
}

func (r *breakerRegistry) nextEdge(now time.Time) (time.Time, bool) {
	var earliest time.Time
	has := false
	r.mu.Lock()
	for _, b := range r.breakers {
		if b == nil {
			continue
		}
		if b.state == "cooldown" && now.Before(b.until) {
			if !has || b.until.Before(earliest) {
				earliest = b.until
				has = true
			}
		}
		if b.probing && now.Before(b.probeUntil) {
			if !has || b.probeUntil.Before(earliest) {
				earliest = b.probeUntil
				has = true
			}
		}
	}
	r.mu.Unlock()
	return earliest, has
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
	if b == nil {
		return RouteHealth{State: "ok"}
	}
	lastSuccessAt := ""
	if !b.lastSuccessAt.IsZero() {
		lastSuccessAt = b.lastSuccessAt.UTC().Format(time.RFC3339)
	}
	if b.state == "" || b.state == "ok" {
		return RouteHealth{State: "ok", LastLatencyMs: b.lastLatencyMs, LastSuccessAt: lastSuccessAt}
	}
	probing := b.probing && now.Before(b.probeUntil)
	if b.state == "cooldown" {
		if !now.Before(b.until) {
			// Cooldown elapsed; ready for a single half-open probe.
			return RouteHealth{State: "half_open", LastError: b.lastError, LastErrorDetail: b.lastErrorDetail, Failures: b.failures, Probing: probing, LastLatencyMs: b.lastLatencyMs, LastSuccessAt: lastSuccessAt}
		}
		u := b.until
		return RouteHealth{State: "cooldown", Until: &u, LastError: b.lastError, LastErrorDetail: b.lastErrorDetail, Failures: b.failures, Probing: probing, LastLatencyMs: b.lastLatencyMs, LastSuccessAt: lastSuccessAt}
	}
	return RouteHealth{State: b.state, LastError: b.lastError, LastErrorDetail: b.lastErrorDetail, Failures: b.failures, Probing: probing, LastLatencyMs: b.lastLatencyMs, LastSuccessAt: lastSuccessAt}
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
