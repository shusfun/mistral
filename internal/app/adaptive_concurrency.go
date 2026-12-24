package app

import (
	"errors"
	"sync"
	"time"
)

const (
	cloudChannelConcurrency           = 8
	cloudChannelConcurrencyMin        = 1
	cloudChannelConcurrencyMax        = 16
	cloudChannelConcurrencyRaiseAfter = 20
)

// isAdaptiveBackoffError reports whether err indicates rate limiting (429 / cloud_rate_limited)
// or explicit upstream overload (503 / 529). Permanent errors (such as insufficient_quota 429
// or upstream_forbidden 503) do not trigger concurrency backoff.
func isAdaptiveBackoffError(err error) bool {
	if err == nil {
		return false
	}
	var pe *protocolHTTPError
	if errors.As(err, &pe) {
		if pe.Permanent {
			return false
		}
		return pe.Code == "cloud_rate_limited" ||
			pe.StatusCode == 429 ||
			pe.StatusCode == 503 ||
			pe.StatusCode == 529
	}
	switch err.Error() {
	case "cloud_rate_limited", "http_503", "http_529":
		return true
	default:
		return false
	}
}

// cloudChannelLimiter pairs a dynamic prioritySemaphore with adaptive concurrency state.
// Lock order is strictly l.mu -> l.sem.mu.
// All state lives strictly in memory and is bounded to configured cloud channels.
type cloudChannelLimiter struct {
	sem *prioritySemaphore

	mu            sync.Mutex
	limit         int
	successStreak int
	cooldownUntil time.Time
	now           func() time.Time
}

func newCloudChannelLimiter() *cloudChannelLimiter {
	return &cloudChannelLimiter{
		sem:   newPrioritySemaphoreWithLimit(cloudChannelConcurrency),
		limit: cloudChannelConcurrency,
		now:   time.Now,
	}
}

func (l *cloudChannelLimiter) nowTime() time.Time {
	if l != nil && l.now != nil {
		return l.now().UTC()
	}
	return time.Now().UTC()
}

// recordSuccess increments the consecutive success counter outside cooldown windows.
// After cloudChannelConcurrencyRaiseAfter consecutive successes, limit increases by 1
// up to cloudChannelConcurrencyMax and waiting requests are woken immediately.
func (l *cloudChannelLimiter) recordSuccess() bool {
	now := l.nowTime()
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.cooldownUntil.IsZero() && now.Before(l.cooldownUntil) {
		return false
	}
	if l.limit >= cloudChannelConcurrencyMax {
		l.successStreak = 0
		return false
	}
	l.successStreak++
	if l.successStreak < cloudChannelConcurrencyRaiseAfter {
		return false
	}
	l.successStreak = 0
	l.limit++
	l.sem.setLimit(l.limit)
	return true
}

// recordBackoff halves the concurrency limit (floored at cloudChannelConcurrencyMin) once
// per cooldown window and clears the consecutive success counter. In-flight requests are
// never interrupted; only newly reserved/dequeued requests observe the lower limit.
func (l *cloudChannelLimiter) recordBackoff(cooldownUntil time.Time) bool {
	now := l.nowTime()
	l.mu.Lock()
	defer l.mu.Unlock()
	l.successStreak = 0
	inCooldown := !l.cooldownUntil.IsZero() && now.Before(l.cooldownUntil)
	if !cooldownUntil.IsZero() && cooldownUntil.After(l.cooldownUntil) {
		l.cooldownUntil = cooldownUntil.UTC()
	}
	if inCooldown {
		return false
	}
	next := l.limit / 2
	if next < cloudChannelConcurrencyMin {
		next = cloudChannelConcurrencyMin
	}
	if next == l.limit {
		return false
	}
	l.limit = next
	l.sem.setLimit(next)
	return true
}

// reset restores the limiter to the initial limit in place so any in-flight requests
// continue sharing the same active counter and waiter queue.
func (l *cloudChannelLimiter) reset() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.limit = cloudChannelConcurrency
	l.successStreak = 0
	l.cooldownUntil = time.Time{}
	l.sem.setLimit(cloudChannelConcurrency)
}

func (l *cloudChannelLimiter) snapshot() (limit int, waiting int) {
	l.mu.Lock()
	limit = l.limit
	l.mu.Unlock()
	_, _, waiting = l.sem.snapshot()
	return limit, waiting
}
