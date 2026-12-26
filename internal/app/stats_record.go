package app

import (
	"encoding/json"
	"time"
	"unicode/utf8"

	"github.com/shusfun/mistral/internal/store"
)

func (s *translationStats) pruneLocked(now time.Time) {
	if len(s.hours) == 0 {
		return
	}
	cutoff := now.Truncate(time.Hour).Add(-(maxStatHours - 1) * time.Hour).Unix()
	pruned := false
	for h := range s.hours {
		if h < cutoff {
			delete(s.hours, h)
			delete(s.dirtyHours, h)
			pruned = true
		}
	}
	if pruned {
		alive := make(map[statsComboKey]struct{}, len(s.combos))
		for _, hourMap := range s.hours {
			for k := range hourMap {
				if k.clientKey != statsOtherKey {
					alive[k] = struct{}{}
				}
			}
		}
		s.combos = alive
	}
}

func (s *translationStats) ensureBucketLocked(now time.Time, client statsClient, routeID, model string) (int64, *statsBucket) {
	s.pruneLocked(now)
	hourUnix := now.Truncate(time.Hour).Unix()

	cKey := clipStatField(client.Key)
	cType := clipStatField(client.Type)
	cID := clipStatField(client.ID)
	if cKey == "" {
		cKey = "unknown"
		cType = "unknown"
		cID = "unknown"
	}
	rID := clipStatField(routeID)
	if rID == "" {
		rID = "unknown"
	}
	m := clipStatField(model)

	key := statsComboKey{clientKey: cKey, routeID: rID, model: m}
	if cKey != statsOtherKey {
		if _, exists := s.combos[key]; !exists {
			if len(s.combos) >= maxStatCombos {
				if rID == statsTerminalFailRoute {
					key = statsComboKey{clientKey: statsOtherKey, routeID: statsTerminalFailRoute, model: ""}
				} else {
					key = statsComboKey{clientKey: statsOtherKey, routeID: statsOtherKey, model: ""}
				}
				cType = statsOtherKey
				cID = statsOtherKey
			} else {
				s.combos[key] = struct{}{}
			}
		}
	}

	hourMap := s.hours[hourUnix]
	if hourMap == nil {
		hourMap = make(map[statsComboKey]*statsBucket, 4)
		s.hours[hourUnix] = hourMap
	}
	b := hourMap[key]
	if b == nil {
		b = &statsBucket{
			clientType: cType,
			clientID:   cID,
		}
		hourMap[key] = b
	}
	s.dirty = true
	s.dirtyHours[hourUnix] = struct{}{}
	return hourUnix, b
}

func (s *translationStats) recordSuccess(now time.Time, client statsClient, routeID, model, source string, durationMs int64, fallback bool) {
	s.recordSuccessN(now, client, routeID, model, source, 1, durationMs, fallback)
}

func (s *translationStats) recordSuccessN(now time.Time, client statsClient, routeID, model, source string, count int, durationMs int64, fallback bool) {
	s.recordSuccessWithFallbackN(now, client, routeID, model, source, count, durationMs, fallback, "", "")
}

func (s *translationStats) recordSuccessWithFallbackN(now time.Time, client statsClient, routeID, model, source string, count int, durationMs int64, fallback bool, fallbackFromRoute, fallbackFromError string) {
	if count <= 0 {
		count = 1
	}
	n := int64(count)
	charCount := int64(utf8.RuneCountInString(source)) * n
	idx := latencyBucketIndex(durationMs)
	sourceKind := s.resolveRouteSourceKind(routeID)
	s.mu.Lock()
	_, b := s.ensureBucketLocked(now, client, routeID, model)
	b.successCount += n
	b.chars += charCount
	b.hist[idx] += n
	if fallback {
		b.fallbackCount += n
	}
	s.statsVersion++
	wb := s.secBucketLocked(now)
	wb.segments += n
	wb.successes += n
	wb.chars += charCount
	wb.hist[idx] += n
	if fallback {
		wb.fallbacks += n
	}
	s.addSegmentOutcomeLocked(now, n, n, 0, 0)
	s.pushRecentLocked(now, client, routeID, model, sourceKind, durationMs, fallback, "", fallbackFromRoute, fallbackFromError)
	s.mu.Unlock()
	s.notifyLive()
}

func (s *translationStats) recordFailure(now time.Time, client statsClient, routeID, model, errCode string) {
	s.recordFailureN(now, client, routeID, model, errCode, 1)
}

// recordAttemptFailureN records a single route attempt failure for route-level stats/health only.
// It does NOT advance segment terminal counters (window_1m, window_1h, since_start, client stats, or recent_segments).
func (s *translationStats) recordAttemptFailureN(now time.Time, client statsClient, routeID, model, errCode string, count int) {
	if count <= 0 {
		count = 1
	}
	n := int64(count)
	s.mu.Lock()
	_, b := s.ensureBucketLocked(now, client, routeID, model)
	b.failureCount += n
	b.errors = addErrorCode(b.errors, errCode, n)
	s.statsVersion++
	s.mu.Unlock()
	s.notifyLive()
}

// recordTerminalFailureN records a segment's terminal failure (when all routes are exhausted).
// Attempt-level route failures are expected to have been recorded via recordAttemptFailureN.
func (s *translationStats) recordTerminalFailureN(now time.Time, client statsClient, routeID, model, errCode string, count int) {
	if count <= 0 {
		count = 1
	}
	n := int64(count)
	sourceKind := s.resolveRouteSourceKind(routeID)
	s.mu.Lock()
	_, tb := s.ensureBucketLocked(now, client, statsTerminalFailRoute, "")
	tb.failureCount += n
	tb.errors = addErrorCode(tb.errors, errCode, n)
	s.statsVersion++
	wb := s.secBucketLocked(now)
	wb.segments += n
	wb.failures += n
	s.addSegmentOutcomeLocked(now, n, 0, n, 0)
	s.pushRecentLocked(now, client, routeID, model, sourceKind, 0, false, errCode, "", "")
	s.mu.Unlock()
	s.notifyLive()
}

// recordFailureN records a terminal failure for callers without separate per-attempt tracking
// (e.g., /v1/chat/completions proxy). It updates both the route bucket and terminal segment counters.
func (s *translationStats) recordFailureN(now time.Time, client statsClient, routeID, model, errCode string, count int) {
	if count <= 0 {
		count = 1
	}
	n := int64(count)
	sourceKind := s.resolveRouteSourceKind(routeID)
	s.mu.Lock()
	_, b := s.ensureBucketLocked(now, client, routeID, model)
	b.failureCount += n
	b.errors = addErrorCode(b.errors, errCode, n)
	_, tb := s.ensureBucketLocked(now, client, statsTerminalFailRoute, "")
	tb.failureCount += n
	tb.errors = addErrorCode(tb.errors, errCode, n)
	s.statsVersion++
	wb := s.secBucketLocked(now)
	wb.segments += n
	wb.failures += n
	s.addSegmentOutcomeLocked(now, n, 0, n, 0)
	s.pushRecentLocked(now, client, routeID, model, sourceKind, 0, false, errCode, "", "")
	s.mu.Unlock()
	s.notifyLive()
}

func (s *translationStats) recordRequest(now time.Time, client statsClient, routeID, model string, count int) {
	if count <= 0 {
		return
	}
	s.mu.Lock()
	_, b := s.ensureBucketLocked(now, client, routeID, model)
	b.requestCount += int64(count)
	s.statsVersion++
	wb := s.secBucketLocked(now)
	wb.requests += int64(count)
	s.mu.Unlock()
	s.notifyLive()
}

func (s *translationStats) recordCacheHit(now time.Time, client statsClient, routeID, model, source string) {
	s.recordCacheHitKind(now, client, routeID, model, source, "cache")
}

func (s *translationStats) recordCacheHitKind(now time.Time, client statsClient, routeID, model, source, sourceKind string) {
	if sourceKind != store.SourceCacheTemplate {
		sourceKind = "cache"
	}
	charCount := int64(utf8.RuneCountInString(source))
	s.mu.Lock()
	_, b := s.ensureBucketLocked(now, client, routeID, model)
	b.cacheHits++
	b.chars += charCount
	s.statsVersion++
	wb := s.secBucketLocked(now)
	wb.segments++
	wb.cacheHits++
	wb.chars += charCount
	s.addSegmentOutcomeLocked(now, 1, 0, 0, 1)
	s.pushRecentLocked(now, client, routeID, model, sourceKind, 0, false, "", "", "")
	s.mu.Unlock()
	s.notifyLive()
}

func (s *translationStats) recordTerm(now time.Time, client statsClient, source string) {
	charCount := int64(utf8.RuneCountInString(source))
	s.mu.Lock()
	_, b := s.ensureBucketLocked(now, client, "term", "")
	b.termKept++
	b.chars += charCount
	s.statsVersion++
	wb := s.secBucketLocked(now)
	wb.segments++
	wb.chars += charCount
	s.addSegmentOutcomeLocked(now, 1, 0, 0, 0)
	s.pushRecentLocked(now, client, "term", "", "term", 0, false, "", "", "")
	s.mu.Unlock()
	s.notifyLive()
}

func (s *translationStats) recordTermMissed(now time.Time, client statsClient, routeID, model string, count int) {
	if count <= 0 {
		return
	}
	s.mu.Lock()
	_, b := s.ensureBucketLocked(now, client, routeID, model)
	b.termMissed += int64(count)
	s.statsVersion++
	s.mu.Unlock()
	s.notifyLive()
}

func (s *translationStats) recordVerbatim(now time.Time, client statsClient, source string) {
	charCount := int64(utf8.RuneCountInString(source))
	s.mu.Lock()
	_, b := s.ensureBucketLocked(now, client, "verbatim", "")
	b.verbatimCount++
	b.chars += charCount
	s.statsVersion++
	wb := s.secBucketLocked(now)
	wb.segments++
	wb.chars += charCount
	s.addSegmentOutcomeLocked(now, 1, 0, 0, 0)
	s.pushRecentLocked(now, client, "verbatim", "", "verbatim", 0, false, "", "", "")
	s.mu.Unlock()
	s.notifyLive()
}

func (s *translationStats) hourCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.hours)
}

func (s *translationStats) comboCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.combos)
}

func (s *translationStats) bucketCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	total := 0
	for _, hm := range s.hours {
		total += len(hm)
	}
	return total
}

func (s *translationStats) isDirty() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dirty
}

func (s *translationStats) loadFromStore(st *store.Store, now time.Time) {
	if st == nil {
		return
	}
	cutoff := now.Truncate(time.Hour).Add(-(maxStatHours - 1) * time.Hour).Unix()
	rows, err := st.LoadHourlyStats(cutoff)
	if err != nil || len(rows) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range rows {
		if r.HourUnix < cutoff {
			continue
		}
		key := statsComboKey{
			clientKey: clipStatField(r.ClientKey),
			routeID:   clipStatField(r.RouteID),
			model:     clipStatField(r.Model),
		}
		cType := clipStatField(r.ClientType)
		cID := clipStatField(r.ClientID)
		if key.clientKey == "" {
			key.clientKey = statsOtherKey
			cType = statsOtherKey
			cID = statsOtherKey
		}
		if key.clientKey != statsOtherKey {
			if _, ok := s.combos[key]; !ok {
				if len(s.combos) >= maxStatCombos {
					if key.routeID == statsTerminalFailRoute {
						key = statsComboKey{clientKey: statsOtherKey, routeID: statsTerminalFailRoute, model: ""}
					} else {
						key = statsComboKey{clientKey: statsOtherKey, routeID: statsOtherKey, model: ""}
					}
					cType = statsOtherKey
					cID = statsOtherKey
				} else {
					s.combos[key] = struct{}{}
				}
			}
		}
		hm := s.hours[r.HourUnix]
		if hm == nil {
			hm = make(map[statsComboKey]*statsBucket, 4)
			s.hours[r.HourUnix] = hm
		}
		b := hm[key]
		if b == nil {
			b = &statsBucket{clientType: cType, clientID: cID}
			hm[key] = b
		}
		b.successCount += r.SuccessCount
		b.failureCount += r.FailureCount
		b.requestCount += r.RequestCount
		b.cacheHits += r.CacheHits
		b.termKept += r.TermKept
		b.termMissed += r.TermMissed
		b.verbatimCount += r.VerbatimCount
		b.fallbackCount += r.FallbackCount
		b.chars += r.Chars
		if r.HistJSON != "" {
			var parsed []int64
			if json.Unmarshal([]byte(r.HistJSON), &parsed) == nil {
				for i := 0; i < len(parsed) && i < statsBucketCount; i++ {
					b.hist[i] += parsed[i]
				}
			}
		}
		if r.ErrorsJSON != "" && r.ErrorsJSON != "{}" {
			var parsed map[string]int64
			if json.Unmarshal([]byte(r.ErrorsJSON), &parsed) == nil {
				for code, cnt := range parsed {
					b.errors = addErrorCode(b.errors, code, cnt)
				}
			}
		}
	}
}

func (s *translationStats) flush(st *store.Store, now time.Time) error {
	if st == nil {
		return nil
	}
	s.mu.Lock()
	if !s.dirty {
		s.mu.Unlock()
		return nil
	}
	s.pruneLocked(now)
	cutoff := now.Truncate(time.Hour).Add(-(maxStatHours - 1) * time.Hour).Unix()
	dirtyHours := make([]int64, 0, len(s.dirtyHours))
	for h := range s.dirtyHours {
		dirtyHours = append(dirtyHours, h)
	}
	var rows []store.HourlyStatRow
	for _, h := range dirtyHours {
		hm := s.hours[h]
		for k, b := range hm {
			histBytes, _ := json.Marshal(b.hist)
			errJSON := "{}"
			if len(b.errors) > 0 {
				if eb, err := json.Marshal(b.errors); err == nil {
					errJSON = string(eb)
				}
			}
			rows = append(rows, store.HourlyStatRow{
				HourUnix:      h,
				ClientKey:     k.clientKey,
				ClientType:    b.clientType,
				ClientID:      b.clientID,
				RouteID:       k.routeID,
				Model:         k.model,
				SuccessCount:  b.successCount,
				FailureCount:  b.failureCount,
				RequestCount:  b.requestCount,
				CacheHits:     b.cacheHits,
				TermKept:      b.termKept,
				TermMissed:    b.termMissed,
				VerbatimCount: b.verbatimCount,
				FallbackCount: b.fallbackCount,
				Chars:         b.chars,
				HistJSON:      string(histBytes),
				ErrorsJSON:    errJSON,
			})
		}
	}
	s.dirty = false
	s.dirtyHours = make(map[int64]struct{})
	s.lastFlushAt = now
	s.mu.Unlock()

	if len(dirtyHours) == 0 {
		return nil
	}
	if err := st.SaveHourlyStats(dirtyHours, rows, cutoff); err != nil {
		s.mu.Lock()
		s.dirty = true
		for _, h := range dirtyHours {
			s.dirtyHours[h] = struct{}{}
		}
		s.mu.Unlock()
		return err
	}
	return nil
}
