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

// isAdaptiveBackoffError reports whether err indicates rate limiting (429 / cloud_rate_limited),
// explicit upstream overload (503 / 529), gateway instability (502 / 504), or timeouts.
// Permanent errors (such as insufficient_quota 429 or upstream_forbidden 503) do not trigger concurrency backoff.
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
			pe.Code == "cloud_timeout" ||
			pe.Code == "deadline_exceeded" ||
			pe.StatusCode == 429 ||
			pe.StatusCode == 502 ||
			pe.StatusCode == 503 ||
			pe.StatusCode == 504 ||
			pe.StatusCode == 529
	}
	switch err.Error() {
	case "cloud_rate_limited", "cloud_timeout", "deadline_exceeded", "http_502", "http_503", "http_504", "http_529", "502", "504":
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
	onChange      func(urgent bool)
}

func (l *cloudChannelLimiter) notify(urgent bool) {
	if l == nil {
		return
	}
	l.mu.Lock()
	cb := l.onChange
	l.mu.Unlock()
	if cb != nil {
		cb(urgent)
	}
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

// recordSuccess increments the consecutive success counter by 1 outside cooldown windows.
func (l *cloudChannelLimiter) recordSuccess() bool {
	return l.recordSuccessWeight(1)
}

// recordSuccessWeight increments the consecutive success counter by clamped weight (1..4)
// outside cooldown windows so multi-segment batches recover faster without spiking to max in one batch.
func (l *cloudChannelLimiter) recordSuccessWeight(n int) bool {
	w := n
	if w < 1 {
		w = 1
	}
	if w > 4 {
		w = 4
	}
	now := l.nowTime()
	l.mu.Lock()
	if !l.cooldownUntil.IsZero() && now.Before(l.cooldownUntil) {
		l.mu.Unlock()
		return false
	}
	if l.limit >= cloudChannelConcurrencyMax {
		hadStreak := l.successStreak != 0
		l.successStreak = 0
		l.mu.Unlock()
		if hadStreak {
			l.notify(false)
		}
		return false
	}
	l.successStreak += w
	if l.successStreak < cloudChannelConcurrencyRaiseAfter {
		l.mu.Unlock()
		return false
	}
	l.successStreak = 0
	l.limit++
	l.sem.setLimit(l.limit)
	l.mu.Unlock()
	l.notify(true)
	return true
}

// recordBackoff halves the concurrency limit (floored at cloudChannelConcurrencyMin) once
// per cooldown window and clears the consecutive success counter. In-flight requests are
// never interrupted; only newly reserved/dequeued requests observe the lower limit.
func (l *cloudChannelLimiter) recordBackoff(cooldownUntil time.Time) bool {
	now := l.nowTime()
	l.mu.Lock()
	prevStreak := l.successStreak
	prevCooldown := l.cooldownUntil
	l.successStreak = 0
	inCooldown := !l.cooldownUntil.IsZero() && now.Before(l.cooldownUntil)
	if !inCooldown && (cooldownUntil.IsZero() || !cooldownUntil.After(now)) {
		cooldownUntil = now.Add(time.Second)
	}
	if !cooldownUntil.IsZero() && cooldownUntil.After(l.cooldownUntil) {
		l.cooldownUntil = cooldownUntil.UTC()
	}
	cooldownChanged := !l.cooldownUntil.Equal(prevCooldown)
	if inCooldown {
		l.mu.Unlock()
		if cooldownChanged || prevStreak != 0 {
			l.notify(cooldownChanged)
		}
		return false
	}
	next := l.limit / 2
	if next < cloudChannelConcurrencyMin {
		next = cloudChannelConcurrencyMin
	}
	if next == l.limit {
		l.mu.Unlock()
		if cooldownChanged || prevStreak != 0 {
			l.notify(cooldownChanged)
		}
		return false
	}
	l.limit = next
	l.sem.setLimit(next)
	l.mu.Unlock()
	l.notify(true)
	return true
}

// reset restores the limiter to the initial limit in place so any in-flight requests
// continue sharing the same active counter and waiter queue.
func (l *cloudChannelLimiter) reset() {
	l.mu.Lock()
	changed := l.limit != cloudChannelConcurrency || l.successStreak != 0 || !l.cooldownUntil.IsZero()
	l.limit = cloudChannelConcurrency
	l.successStreak = 0
	l.cooldownUntil = time.Time{}
	l.sem.setLimit(cloudChannelConcurrency)
	l.mu.Unlock()
	if changed {
		l.notify(true)
	}
}

func (l *cloudChannelLimiter) nextEdge(now time.Time) (time.Time, bool) {
	l.mu.Lock()
	cd := l.cooldownUntil
	l.mu.Unlock()
	if !cd.IsZero() && now.Before(cd) {
		return cd, true
	}
	return time.Time{}, false
}

func (l *cloudChannelLimiter) snapshot() (limit int, waiting int) {
	limit, _, waiting, _, _ = l.snapshotDetail()
	return limit, waiting
}

func (l *cloudChannelLimiter) snapshotDetail() (limit, active, waiting, successStreak int, cooldownUntil time.Time) {
	now := l.nowTime()
	l.mu.Lock()
	limit = l.limit
	successStreak = l.successStreak
	if !l.cooldownUntil.IsZero() && now.Before(l.cooldownUntil) {
		cooldownUntil = l.cooldownUntil
	}
	l.mu.Unlock()
	_, active, waiting = l.sem.snapshot()
	return limit, active, waiting, successStreak, cooldownUntil
}
