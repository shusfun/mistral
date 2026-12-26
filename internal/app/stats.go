package app

import (
	"crypto/subtle"
	"encoding/json"
	"math"
	"net/http"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/shusfun/mistral/internal/store"
)

const (
	maxStatHours           = 48
	maxStatCombos          = 64
	maxErrorCodesPerBucket = 8
	maxStatFieldLen        = 128
	statsOtherKey          = "other"
	statsFlushInterval     = 5 * time.Minute
	statsBucketCount       = 10 // 9 fixed upper bounds + 1 overflow (>12800ms)
	liveWindowSeconds      = 60
	liveWindowMinutes      = 60
	liveRecentCapacity     = 30
	statsTerminalFailRoute = "__segment_fail__"
)

type TranslationWindow struct {
	Segments  int64 `json:"segments"`
	Successes int64 `json:"successes"`
	Failures  int64 `json:"failures"`
	CacheHits int64 `json:"cache_hits"`
}

type TranslationSinceStart struct {
	StartedAt string `json:"started_at"` // RFC3339 UTC
	TranslationWindow
}

type LiveWindow1m struct {
	Segments  int64 `json:"segments"`
	Chars     int64 `json:"chars"`
	Requests  int64 `json:"requests"`
	Successes int64 `json:"successes"`
	Failures  int64 `json:"failures"`
	CacheHits int64 `json:"cache_hits"`
	Fallbacks int64 `json:"fallbacks"`
	P50Ms     int64 `json:"p50_ms"`
}

type LiveSegmentEvent struct {
	TS          string `json:"ts"`
	ClientType  string `json:"client_type"` // t3pt|extension|manager|api|curate
	ClientLabel string `json:"client_label"`
	RouteID     string `json:"route_id"`
	Model       string `json:"model"`
	SourceKind  string `json:"source_kind"` // cloud|local|cache|cache-template|term|verbatim|deepl
	DurationMs        int64  `json:"duration_ms"`
	Fallback          bool   `json:"fallback"`
	FallbackFromRoute string `json:"fallback_from_route,omitempty"`
	FallbackFromError string `json:"fallback_from_error,omitempty"`
	Error             string `json:"error"`
}

type LiveStoreCache struct {
	Lookups int64 `json:"lookups"`
	Hits    int64 `json:"hits"`
}

type LiveSnapshot struct {
	StatsVersion      uint64                 `json:"stats_version"`
	PrimaryRoute      PrimaryRoute           `json:"primary_route"`
	RouteHealth       map[string]RouteHealth `json:"route_health"`
	Window1m          LiveWindow1m           `json:"window_1m"`
	SinceStart        TranslationSinceStart  `json:"since_start"`
	Window1h          TranslationWindow      `json:"window_1h"`
	RecentSegments    []LiveSegmentEvent     `json:"recent_segments"`
	CurateRunning     bool                   `json:"curate_running"`
	InflightUnique    int                    `json:"inflight_unique"`
	InflightCoalesced int                    `json:"inflight_coalesced,omitempty"`
	StoreCache        LiveStoreCache         `json:"store_cache"`
}

type liveMinBucket struct {
	min int64
	TranslationWindow
}

type liveSecBucket struct {
	sec       int64
	segments  int64
	chars     int64
	requests  int64
	successes int64
	failures  int64
	cacheHits int64
	fallbacks int64
	hist      [statsBucketCount]int64
}

// Fixed latency histogram upper bounds (ms). Bucket 9 holds values > 12800 ms.
var latencyBucketBoundsMs = [statsBucketCount - 1]int64{
	50, 100, 200, 400, 800, 1600, 3200, 6400, 12800,
}

const latencyOverflowValueMs int64 = 25600

type statsClient struct {
	Key  string
	Type string
	ID   string
}

type statsComboKey struct {
	clientKey string
	routeID   string
	model     string
}

type statsBucket struct {
	clientType    string
	clientID      string
	successCount  int64
	failureCount  int64
	requestCount  int64
	cacheHits     int64
	termKept      int64
	termMissed    int64
	verbatimCount int64
	fallbackCount int64
	chars         int64
	hist          [statsBucketCount]int64
	errors        map[string]int64
}

type translationStats struct {
	mu              sync.Mutex
	hours           map[int64]map[statsComboKey]*statsBucket
	combos          map[statsComboKey]struct{}
	dirtyHours      map[int64]struct{}
	dirty           bool
	lastFlushAt     time.Time
	statsVersion    uint64
	startedAt       time.Time
	sinceStart      TranslationWindow
	windowBuckets   [liveWindowSeconds]liveSecBucket
	minuteBuckets   [liveWindowMinutes]liveMinBucket
	recentSegments  [liveRecentCapacity]LiveSegmentEvent
	recentHead      int
	recentCount     int
	onLiveChange    func()
	routeKindLookup func(routeID string) string
}

func (s *translationStats) notifyLive() {
	if s == nil {
		return
	}
	s.mu.Lock()
	cb := s.onLiveChange
	s.mu.Unlock()
	if cb != nil {
		cb()
	}
}

func (s *translationStats) resolveRouteSourceKind(routeID string) string {
	if routeID == "local" {
		return "local"
	}
	if routeID == "term" {
		return "term"
	}
	if routeID == "verbatim" {
		return "verbatim"
	}
	if routeID == "cache" {
		return "cache"
	}
	s.mu.Lock()
	fn := s.routeKindLookup
	s.mu.Unlock()
	if fn != nil {
		if k := fn(routeID); k != "" {
			return k
		}
	}
	return "cloud"
}

func liveClientType(cType string) string {
	switch cType {
	case clientTypeT3PowerTools:
		return "t3pt"
	case clientTypeBrowserExtension:
		return "extension"
	case "glossary_curate":
		return "curate"
	case "manager":
		return "manager"
	case "api":
		return "api"
	default:
		return clipStatField(cType)
	}
}

func (s *translationStats) secBucketLocked(now time.Time) *liveSecBucket {
	sec := now.Unix()
	idx := int(sec % liveWindowSeconds)
	if idx < 0 {
		idx += liveWindowSeconds
	}
	b := &s.windowBuckets[idx]
	if b.sec != sec {
		*b = liveSecBucket{sec: sec}
	}
	return b
}

func (s *translationStats) minBucketLocked(now time.Time) *liveMinBucket {
	min := now.Unix() / 60
	idx := int(min % liveWindowMinutes)
	if idx < 0 {
		idx += liveWindowMinutes
	}
	b := &s.minuteBuckets[idx]
	if b.min != min {
		*b = liveMinBucket{min: min}
	}
	return b
}

func (s *translationStats) addSegmentOutcomeLocked(now time.Time, seg, succ, fail, hit int64) {
	s.sinceStart.Segments += seg
	s.sinceStart.Successes += succ
	s.sinceStart.Failures += fail
	s.sinceStart.CacheHits += hit

	mb := s.minBucketLocked(now)
	mb.Segments += seg
	mb.Successes += succ
	mb.Failures += fail
	mb.CacheHits += hit
}

func (s *translationStats) sinceStartSnapshot() TranslationSinceStart {
	if s == nil {
		return TranslationSinceStart{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	startedAt := ""
	if !s.startedAt.IsZero() {
		startedAt = s.startedAt.UTC().Format(time.RFC3339)
	}
	return TranslationSinceStart{
		StartedAt:         startedAt,
		TranslationWindow: s.sinceStart,
	}
}

func (s *translationStats) window1hSnapshot(now time.Time) TranslationWindow {
	if s == nil {
		return TranslationWindow{}
	}
	nowMin := now.Unix() / 60
	cutoff := nowMin - liveWindowMinutes
	var win TranslationWindow
	s.mu.Lock()
	for i := range s.minuteBuckets {
		b := &s.minuteBuckets[i]
		if b.min > cutoff && b.min <= nowMin {
			win.Segments += b.Segments
			win.Successes += b.Successes
			win.Failures += b.Failures
			win.CacheHits += b.CacheHits
		}
	}
	s.mu.Unlock()
	return win
}

func (s *translationStats) pushRecentLocked(now time.Time, client statsClient, routeID, model, sourceKind string, durationMs int64, fallback bool, errCode, fallbackFromRoute, fallbackFromError string) {
	if durationMs < 0 {
		durationMs = 0
	}
	ev := LiveSegmentEvent{
		TS:          now.UTC().Format(time.RFC3339Nano),
		ClientType:  liveClientType(client.Type),
		ClientLabel: client.ID,
		RouteID:     clipStatField(routeID),
		Model:       clipStatField(model),
		SourceKind:  sourceKind,
		DurationMs:  durationMs,
		Fallback:    fallback,
		Error:       clipStatField(errCode),
	}
	if fallback {
		ev.FallbackFromRoute = clipStatField(fallbackFromRoute)
		ev.FallbackFromError = clipStatField(fallbackFromError)
	}
	s.recentSegments[s.recentHead] = ev
	s.recentHead = (s.recentHead + 1) % liveRecentCapacity
	if s.recentCount < liveRecentCapacity {
		s.recentCount++
	}
}

func (s *translationStats) liveSnapshot(now time.Time, grantLabels map[string]string) (uint64, LiveWindow1m, []LiveSegmentEvent) {
	nowSec := now.Unix()
	cutoff := nowSec - liveWindowSeconds
	var win LiveWindow1m
	var hist [statsBucketCount]int64

	s.mu.Lock()
	ver := s.statsVersion
	for i := range s.windowBuckets {
		b := &s.windowBuckets[i]
		if b.sec > cutoff && b.sec <= nowSec {
			win.Segments += b.segments
			win.Chars += b.chars
			win.Requests += b.requests
			win.Successes += b.successes
			win.Failures += b.failures
			win.CacheHits += b.cacheHits
			win.Fallbacks += b.fallbacks
			mergeHistogram(&hist, b.hist)
		}
	}
	recent := make([]LiveSegmentEvent, s.recentCount)
	for i := 0; i < s.recentCount; i++ {
		idx := (s.recentHead - 1 - i + liveRecentCapacity) % liveRecentCapacity
		ev := s.recentSegments[idx]
		rawType := ev.ClientType
		switch rawType {
		case "t3pt":
			rawType = clientTypeT3PowerTools
		case "extension":
			rawType = clientTypeBrowserExtension
		case "curate":
			rawType = "glossary_curate"
		}
		ev.ClientLabel = defaultClientDisplayName(rawType, ev.ClientLabel, grantLabels)
		recent[i] = ev
	}
	s.mu.Unlock()
	win.P50Ms = histogramPercentileMs(hist, 0.50)
	return ver, win, recent
}

func (s *translationStats) nextWindowExpiry(now time.Time) (time.Time, bool) {
	if s == nil {
		return time.Time{}, false
	}
	nowSec := now.Unix()
	secCutoff := nowSec - liveWindowSeconds
	nowMin := nowSec / 60
	minCutoff := nowMin - liveWindowMinutes
	var earliestSec, earliestMin int64
	hasSec, hasMin := false, false
	s.mu.Lock()
	for i := range s.windowBuckets {
		b := &s.windowBuckets[i]
		if b.sec <= secCutoff || b.sec > nowSec {
			continue
		}
		if b.segments == 0 && b.chars == 0 && b.requests == 0 && b.successes == 0 && b.failures == 0 && b.cacheHits == 0 && b.fallbacks == 0 {
			continue
		}
		if !hasSec || b.sec < earliestSec {
			earliestSec = b.sec
			hasSec = true
		}
	}
	for i := range s.minuteBuckets {
		b := &s.minuteBuckets[i]
		if b.min <= minCutoff || b.min > nowMin {
			continue
		}
		if b.Segments == 0 && b.Successes == 0 && b.Failures == 0 && b.CacheHits == 0 {
			continue
		}
		if !hasMin || b.min < earliestMin {
			earliestMin = b.min
			hasMin = true
		}
	}
	s.mu.Unlock()

	var earliest time.Time
	has := false
	consider := func(exp time.Time) {
		if !now.Before(exp) {
			return
		}
		if !has || exp.Before(earliest) {
			earliest = exp
			has = true
		}
	}
	if hasSec {
		consider(time.Unix(earliestSec+liveWindowSeconds, 0).UTC())
	}
	if hasMin {
		consider(time.Unix((earliestMin+liveWindowMinutes)*60, 0).UTC())
	}
	return earliest, has
}

func newTranslationStats() *translationStats {
	return &translationStats{
		hours:      make(map[int64]map[statsComboKey]*statsBucket),
		combos:     make(map[statsComboKey]struct{}),
		dirtyHours: make(map[int64]struct{}),
		startedAt:  time.Now().UTC(),
	}
}

func clipStatField(s string) string {
	s = strings.TrimSpace(s)
	if len(s) <= maxStatFieldLen {
		return s
	}
	// Trim at a valid UTF-8 boundary.
	for n := maxStatFieldLen; n > 0; n-- {
		if utf8.ValidString(s[:n]) {
			return s[:n]
		}
	}
	return ""
}

func latencyBucketIndex(durationMs int64) int {
	if durationMs < 0 {
		durationMs = 0
	}
	for i, bound := range latencyBucketBoundsMs {
		if durationMs <= bound {
			return i
		}
	}
	return statsBucketCount - 1
}

func histogramPercentileMs(hist [statsBucketCount]int64, p float64) int64 {
	var total int64
	for _, n := range hist {
		total += n
	}
	if total <= 0 {
		return 0
	}
	rank := int64(math.Ceil(p * float64(total)))
	if rank < 1 {
		rank = 1
	}
	var cum int64
	for i, n := range hist {
		cum += n
		if cum >= rank {
			if i < len(latencyBucketBoundsMs) {
				return latencyBucketBoundsMs[i]
			}
			return latencyOverflowValueMs
		}
	}
	return latencyOverflowValueMs
}

func addErrorCode(dst map[string]int64, code string, delta int64) map[string]int64 {
	if delta <= 0 {
		return dst
	}
	code = clipStatField(code)
	if code == "" {
		code = statsOtherKey
	}
	if dst == nil {
		dst = make(map[string]int64, 2)
	}
	if _, ok := dst[code]; ok {
		dst[code] += delta
		return dst
	}
	if code == statsOtherKey {
		dst[statsOtherKey] += delta
		return dst
	}
	named := len(dst)
	if _, hasOther := dst[statsOtherKey]; hasOther {
		named--
	}
	if named < maxErrorCodesPerBucket {
		dst[code] += delta
		return dst
	}
	dst[statsOtherKey] += delta
	return dst
}

func mergeHistogram(dst *[statsBucketCount]int64, src [statsBucketCount]int64) {
	for i := range dst {
		dst[i] += src[i]
	}
}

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

// --- API view types ---

type RouteStatsView struct {
	RouteID       string           `json:"route_id"`
	RouteLabel    string           `json:"route_label"`
	Model         string           `json:"model"`
	TotalSegments int64            `json:"total_segments"`
	SuccessCount  int64            `json:"success_count"`
	FailureCount  int64            `json:"failure_count"`
	RequestCount  int64            `json:"request_count"`
	CacheHits     int64            `json:"cache_hits"`
	TermKept      int64            `json:"term_kept"`
	TermMissed    int64            `json:"term_missed"`
	VerbatimCount int64            `json:"verbatim_count"`
	FallbackCount int64            `json:"fallback_count"`
	Chars         int64            `json:"chars"`
	SuccessRate   *float64         `json:"success_rate"`
	P50Ms         int64            `json:"p50_ms"`
	P95Ms         int64            `json:"p95_ms"`
	Errors        map[string]int64 `json:"errors"`
}

type ClientStatsView struct {
	ClientKey         string           `json:"client_key"`
	ClientType        string           `json:"client_type"`
	ClientID          string           `json:"client_id"`
	DisplayName       string           `json:"display_name"`
	TotalSegments     int64            `json:"total_segments"`
	SuccessCount      int64            `json:"success_count"`
	FailureCount      int64            `json:"failure_count"`
	RequestCount      int64            `json:"request_count"`
	CacheHits         int64            `json:"cache_hits"`
	TermKept          int64            `json:"term_kept"`
	TermMissed        int64            `json:"term_missed"`
	VerbatimCount     int64            `json:"verbatim_count"`
	FallbackCount     int64            `json:"fallback_count"`
	Chars             int64            `json:"chars"`
	SuccessRate       *float64         `json:"success_rate"`
	CacheHitRate      *float64         `json:"cache_hit_rate"`
	P50Ms             int64            `json:"p50_ms"`
	P95Ms             int64            `json:"p95_ms"`
	PrimaryRouteID    string           `json:"primary_route_id"`
	PrimaryRouteLabel string           `json:"primary_route_label"`
	PrimaryModel      string           `json:"primary_model"`
	Errors            map[string]int64 `json:"errors"`
	Routes            []RouteStatsView `json:"routes"`
}

type StatsResponse struct {
	Window        string            `json:"window"`
	WindowStart   string            `json:"window_start"`
	WindowEnd     string            `json:"window_end"`
	Timezone      string            `json:"timezone"`
	TotalSegments int64             `json:"total_segments"`
	TotalRequests int64             `json:"total_requests"`
	Clients       []ClientStatsView `json:"clients"`
}

func resolveStatsWindowBounds(now time.Time, window string) (string, time.Time, int64, bool) {
	loc := now.Location()
	localNow := now.In(loc)
	switch window {
	case "", "today":
		start := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, loc)
		return "today", start, start.Unix(), true
	case "1h":
		start := localNow.Add(-1 * time.Hour)
		return "1h", start, start.Unix() - 3599, true
	case "24h":
		start := localNow.Add(-24 * time.Hour)
		return "24h", start, start.Unix() - 3599, true
	case "48h":
		start := localNow.Add(-48 * time.Hour)
		return "48h", start, start.Unix() - 3599, true
	default:
		return "", time.Time{}, 0, false
	}
}

func ratePtr(num, den int64) *float64 {
	if den <= 0 {
		return nil
	}
	v := math.Round(float64(num)*10000/float64(den)) / 10000
	return &v
}

func defaultClientDisplayName(cType, cID string, grantLabels map[string]string) string {
	key := clientPresenceKey(cType, cID)
	if lbl, ok := grantLabels[key]; ok && lbl != "" {
		return lbl
	}
	switch cType {
	case clientTypeT3PowerTools:
		return "T3 PowerTools"
	case clientTypeBrowserExtension:
		return safeGrantLabel(cType, cID, "")
	case "manager":
		return "manager"
	case "api":
		return "api"
	case "glossary_curate":
		return "术语整理"
	case statsOtherKey:
		return statsOtherKey
	default:
		return "unknown"
	}
}

func defaultRouteDisplayLabel(routeID string, channelLabels map[string]string) string {
	if lbl, ok := channelLabels[routeID]; ok && lbl != "" {
		return lbl
	}
	return routeID
}

func compareRouteStatsView(a, b RouteStatsView) bool {
	wa := a.SuccessCount + a.FailureCount
	wb := b.SuccessCount + b.FailureCount
	if wa != wb {
		return wa > wb
	}
	if a.RequestCount != b.RequestCount {
		return a.RequestCount > b.RequestCount
	}
	if a.TotalSegments != b.TotalSegments {
		return a.TotalSegments > b.TotalSegments
	}
	if a.RouteID != b.RouteID {
		return a.RouteID < b.RouteID
	}
	return a.Model < b.Model
}

func isRealStatsRoute(routeID string) bool {
	return routeID != "cache" && routeID != "term" && routeID != "verbatim"
}

func (s *translationStats) query(now time.Time, window string, channelLabels, grantLabels map[string]string) StatsResponse {
	winName, winStart, minHourUnix, ok := resolveStatsWindowBounds(now, window)
	if !ok {
		winName = "today"
		localNow := now.In(now.Location())
		winStart = time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, now.Location())
		minHourUnix = winStart.Unix()
	}
	tzName, _ := now.In(now.Location()).Zone()

	type routeAggKey struct {
		routeID string
		model   string
	}
	type clientAgg struct {
		clientKey  string
		clientType string
		clientID   string
		total      statsBucket
		routes     map[routeAggKey]*statsBucket
	}

	s.mu.Lock()
	s.pruneLocked(now)
	aggByClient := make(map[string]*clientAgg)
	for h, hm := range s.hours {
		if h < minHourUnix {
			continue
		}
		for k, b := range hm {
			ca := aggByClient[k.clientKey]
			if ca == nil {
				ca = &clientAgg{
					clientKey:  k.clientKey,
					clientType: b.clientType,
					clientID:   b.clientID,
					routes:     make(map[routeAggKey]*statsBucket),
				}
				aggByClient[k.clientKey] = ca
			}
			if k.routeID == statsTerminalFailRoute {
				ca.total.failureCount += b.failureCount
				for code, cnt := range b.errors {
					ca.total.errors = addErrorCode(ca.total.errors, code, cnt)
				}
				continue
			}
			ca.total.successCount += b.successCount
			ca.total.requestCount += b.requestCount
			ca.total.cacheHits += b.cacheHits
			ca.total.termKept += b.termKept
			ca.total.termMissed += b.termMissed
			ca.total.verbatimCount += b.verbatimCount
			ca.total.fallbackCount += b.fallbackCount
			ca.total.chars += b.chars
			mergeHistogram(&ca.total.hist, b.hist)

			rk := routeAggKey{routeID: k.routeID, model: k.model}
			rb := ca.routes[rk]
			if rb == nil {
				rb = &statsBucket{}
				ca.routes[rk] = rb
			}
			rb.successCount += b.successCount
			rb.failureCount += b.failureCount
			rb.requestCount += b.requestCount
			rb.cacheHits += b.cacheHits
			rb.termKept += b.termKept
			rb.termMissed += b.termMissed
			rb.verbatimCount += b.verbatimCount
			rb.fallbackCount += b.fallbackCount
			rb.chars += b.chars
			mergeHistogram(&rb.hist, b.hist)
			for code, cnt := range b.errors {
				rb.errors = addErrorCode(rb.errors, code, cnt)
			}
		}
	}
	s.mu.Unlock()

	clients := make([]ClientStatsView, 0, len(aggByClient))
	var grandTotal int64
	var grandRequests int64
	for _, ca := range aggByClient {
		routes := make([]RouteStatsView, 0, len(ca.routes))
		for rk, rb := range ca.routes {
			segTotal := rb.successCount + rb.failureCount + rb.cacheHits + rb.termKept + rb.verbatimCount
			errMap := rb.errors
			if errMap == nil {
				errMap = map[string]int64{}
			}
			rLabel := defaultRouteDisplayLabel(rk.routeID, channelLabels)
			routes = append(routes, RouteStatsView{
				RouteID:       rk.routeID,
				RouteLabel:    rLabel,
				Model:         rk.model,
				TotalSegments: segTotal,
				SuccessCount:  rb.successCount,
				FailureCount:  rb.failureCount,
				RequestCount:  rb.requestCount,
				CacheHits:     rb.cacheHits,
				TermKept:      rb.termKept,
				TermMissed:    rb.termMissed,
				VerbatimCount: rb.verbatimCount,
				FallbackCount: rb.fallbackCount,
				Chars:         rb.chars,
				SuccessRate:   ratePtr(rb.successCount, rb.successCount+rb.failureCount),
				P50Ms:         histogramPercentileMs(rb.hist, 0.50),
				P95Ms:         histogramPercentileMs(rb.hist, 0.95),
				Errors:        errMap,
			})
		}
		sort.Slice(routes, func(i, j int) bool {
			return compareRouteStatsView(routes[i], routes[j])
		})

		var primaryID, primaryLabel, primaryModel string
		for _, rv := range routes {
			if isRealStatsRoute(rv.RouteID) {
				primaryID = rv.RouteID
				primaryLabel = rv.RouteLabel
				primaryModel = rv.Model
				break
			}
		}

		cTotal := ca.total.successCount + ca.total.failureCount + ca.total.cacheHits + ca.total.termKept + ca.total.verbatimCount
		grandTotal += cTotal
		grandRequests += ca.total.requestCount
		cErr := ca.total.errors
		if cErr == nil {
			cErr = map[string]int64{}
		}
		if primaryID == "" && len(routes) > 0 {
			primaryID = routes[0].RouteID
			primaryLabel = routes[0].RouteLabel
			primaryModel = routes[0].Model
		}
		clients = append(clients, ClientStatsView{
			ClientKey:         ca.clientKey,
			ClientType:        ca.clientType,
			ClientID:          ca.clientID,
			DisplayName:       defaultClientDisplayName(ca.clientType, ca.clientID, grantLabels),
			TotalSegments:     cTotal,
			SuccessCount:      ca.total.successCount,
			FailureCount:      ca.total.failureCount,
			RequestCount:      ca.total.requestCount,
			CacheHits:         ca.total.cacheHits,
			TermKept:          ca.total.termKept,
			TermMissed:        ca.total.termMissed,
			VerbatimCount:     ca.total.verbatimCount,
			FallbackCount:     ca.total.fallbackCount,
			Chars:             ca.total.chars,
			SuccessRate:       ratePtr(ca.total.successCount, ca.total.successCount+ca.total.failureCount),
			CacheHitRate:      ratePtr(ca.total.cacheHits, ca.total.successCount+ca.total.failureCount+ca.total.cacheHits),
			P50Ms:             histogramPercentileMs(ca.total.hist, 0.50),
			P95Ms:             histogramPercentileMs(ca.total.hist, 0.95),
			PrimaryRouteID:    primaryID,
			PrimaryRouteLabel: primaryLabel,
			PrimaryModel:      primaryModel,
			Errors:            cErr,
			Routes:            routes,
		})
	}
	sort.Slice(clients, func(i, j int) bool {
		if clients[i].TotalSegments != clients[j].TotalSegments {
			return clients[i].TotalSegments > clients[j].TotalSegments
		}
		if clients[i].RequestCount != clients[j].RequestCount {
			return clients[i].RequestCount > clients[j].RequestCount
		}
		return clients[i].ClientKey < clients[j].ClientKey
	})

	return StatsResponse{
		Window:        winName,
		WindowStart:   winStart.Format(time.RFC3339),
		WindowEnd:     now.In(now.Location()).Format(time.RFC3339),
		Timezone:      tzName,
		TotalSegments: grandTotal,
		TotalRequests: grandRequests,
		Clients:       clients,
	}
}

// --- App integration helpers ---

func (a *App) ensureStats() *translationStats {
	root := a.root()
	root.mu.Lock()
	if root.stats != nil {
		st := root.stats
		root.mu.Unlock()
		return st
	}
	root.mu.Unlock()

	collector := newTranslationStats()
	collector.onLiveChange = func() {
		root.markLiveDirty()
	}
	collector.routeKindLookup = root.routeKind
	if dbStore, _ := root.existingTranslationStore(); dbStore != nil {
		collector.loadFromStore(dbStore, time.Now())
	}

	root.mu.Lock()
	if root.stats != nil {
		existing := root.stats
		root.mu.Unlock()
		return existing
	}
	root.stats = collector
	root.mu.Unlock()
	return collector
}

func (a *App) statsFlushLoop() {
	ticker := time.NewTicker(statsFlushInterval)
	defer ticker.Stop()
	for {
		select {
		case <-a.closed:
			return
		case now := <-ticker.C:
			a.mu.Lock()
			st := a.stats
			dbStore := a.store
			a.mu.Unlock()
			if st == nil || !st.isDirty() {
				continue
			}
			if dbStore == nil {
				dbStore = a.ensureTranslationStore()
			}
			_ = st.flush(dbStore, now)
		}
	}
}

func (a *App) flushStatsOnClose(st *store.Store) {
	a.mu.Lock()
	collector := a.stats
	dir := a.dataDir
	a.mu.Unlock()
	if collector == nil || !collector.isDirty() {
		return
	}
	if st != nil {
		_ = collector.flush(st, time.Now())
		return
	}
	tmpStore, err := store.Open(filepath.Join(dir, "translation.sqlite3"), ValidTranslatedSegment)
	if err != nil {
		return
	}
	defer func() { _ = tmpStore.Close() }()
	_ = collector.flush(tmpStore, time.Now())
}

func (a *App) statsClientFromRequest(r *http.Request) statsClient {
	if r == nil {
		return statsClient{Key: "unknown", Type: "unknown", ID: "unknown"}
	}
	root := a.root()
	expected := root.token()
	if g, ok := root.clientGrantFromRequest(r); ok {
		cid := strings.ToLower(strings.TrimSpace(g.ClientID))
		return statsClient{Key: clientPresenceKey(g.ClientType, cid), Type: g.ClientType, ID: cid}
	}
	if value := r.Header.Get("Authorization"); strings.HasPrefix(value, "Bearer ") {
		bearer := strings.TrimPrefix(value, "Bearer ")
		if expected != "" && subtle.ConstantTimeCompare([]byte(bearer), []byte(expected)) == 1 {
			if r.Header.Get("X-Mistral-UI") == "1" {
				return statsClient{Key: "manager", Type: "manager", ID: "manager"}
			}
			return statsClient{Key: "api", Type: "api", ID: "api"}
		}
	}
	if expected != "" {
		if c, err := r.Cookie("mistral_session"); err == nil && subtle.ConstantTimeCompare([]byte(c.Value), []byte(expected)) == 1 {
			return statsClient{Key: "manager", Type: "manager", ID: "manager"}
		}
	}
	return statsClient{Key: "unknown", Type: "unknown", ID: "unknown"}
}

func (a *App) recordStatRequest(r *http.Request, routeID, model string, count int) {
	if count <= 0 {
		return
	}
	a.root().ensureStats().recordRequest(time.Now(), a.statsClientFromRequest(r), routeID, model, count)
}

func (a *App) recordStatVerbatim(r *http.Request, source string) {
	a.root().ensureStats().recordVerbatim(time.Now(), a.statsClientFromRequest(r), source)
}

func (a *App) recordStatTerm(r *http.Request, source string) {
	a.root().ensureStats().recordTerm(time.Now(), a.statsClientFromRequest(r), source)
}

func (a *App) recordStatLookupHit(r *http.Request, source, hitSource string) {
	rid, model := "cache", ""
	if parsedRID, parsedModel := store.ParseScopeRouteAndModel(hitSource); parsedRID != "" {
		rid, model = parsedRID, parsedModel
	}
	a.root().ensureStats().recordCacheHitKind(time.Now(), a.statsClientFromRequest(r), rid, model, source, hitSource)
}

func (a *App) recordStatLookupBatch(r *http.Request, items []store.LookupItem, res store.LookupResult) {
	if len(items) == 0 || len(res.Translations) == 0 {
		return
	}
	stats := a.root().ensureStats()
	client := a.statsClientFromRequest(r)
	now := time.Now()
	for i, item := range items {
		if i >= len(res.Translations) || res.Translations[i] == nil {
			continue
		}
		src := ""
		if i < len(res.Sources) {
			src = res.Sources[i]
		}
		if src == "term" {
			stats.recordTerm(now, client, item.Source)
			continue
		}
		rid, model := "cache", ""
		if parsedRID, parsedModel := store.ParseScopeRouteAndModel(src); parsedRID != "" {
			rid, model = parsedRID, parsedModel
		}
		stats.recordCacheHitKind(now, client, rid, model, item.Source, src)
	}
}

type segmentStatTracker struct {
	mu               sync.Mutex
	stats            *translationStats
	client           statsClient
	source           string
	count            int
	started          time.Time
	priorFailed      bool
	firstFailedRoute string
	firstFailedError string
	done             bool
}

func (a *App) newSegmentStat(r *http.Request, source string, count int) *segmentStatTracker {
	return &segmentStatTracker{
		stats:   a.root().ensureStats(),
		client:  a.statsClientFromRequest(r),
		source:  source,
		count:   count,
		started: time.Now(),
	}
}

func (t *segmentStatTracker) req(routeID, model string, count int) {
	if t == nil || count <= 0 {
		return
	}
	t.stats.recordRequest(time.Now(), t.client, routeID, model, count)
}

func (t *segmentStatTracker) ok(routeID, model string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	if t.done {
		t.mu.Unlock()
		return
	}
	t.done = true
	fallback := t.priorFailed
	fromRoute := t.firstFailedRoute
	fromErr := t.firstFailedError
	t.mu.Unlock()
	t.stats.recordSuccessWithFallbackN(time.Now(), t.client, routeID, model, t.source, t.count, time.Since(t.started).Milliseconds(), fallback, fromRoute, fromErr)
}

func (t *segmentStatTracker) termMissed(routeID, model string, count int) {
	if t == nil || count <= 0 {
		return
	}
	t.stats.recordTermMissed(time.Now(), t.client, routeID, model, count)
}

func (t *segmentStatTracker) fail(routeID, model string, err error) {
	if t == nil {
		return
	}
	code := "translation_failed"
	if err != nil && strings.TrimSpace(err.Error()) != "" {
		code = err.Error()
	}
	t.mu.Lock()
	t.priorFailed = true
	if t.firstFailedRoute == "" {
		t.firstFailedRoute = routeID
		t.firstFailedError = code
	}
	t.mu.Unlock()
	t.stats.recordAttemptFailureN(time.Now(), t.client, routeID, model, code, t.count)
}

func (t *segmentStatTracker) giveUp(routeID, model string, err error) {
	if t == nil {
		return
	}
	t.mu.Lock()
	if t.done {
		t.mu.Unlock()
		return
	}
	t.done = true
	t.mu.Unlock()
	code := "translation_failed"
	if err != nil && strings.TrimSpace(err.Error()) != "" {
		code = err.Error()
	}
	t.stats.recordTerminalFailureN(time.Now(), t.client, routeID, model, code, t.count)
}

type proxyStatTracker struct {
	stats   *translationStats
	client  statsClient
	model   string
	source  string
	started time.Time
	status  int
	done    bool
}

func (a *App) newProxyStat(r *http.Request, model string, body []byte) *proxyStatTracker {
	var parsed struct {
		Messages []struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"messages"`
	}
	var b strings.Builder
	if json.Unmarshal(body, &parsed) == nil {
		for _, m := range parsed.Messages {
			if m.Role == "user" || m.Role == "" {
				b.WriteString(m.Content)
			}
		}
	}
	return &proxyStatTracker{
		stats:   a.root().ensureStats(),
		client:  a.statsClientFromRequest(r),
		model:   model,
		source:  b.String(),
		started: time.Now(),
	}
}

func (t *proxyStatTracker) noteStatus(status int) {
	if t != nil {
		t.status = status
	}
}

func (t *proxyStatTracker) finish(status int, errCode string) {
	if t == nil || t.done {
		return
	}
	t.done = true
	if status > 0 {
		t.status = status
	}
	if errCode != "" {
		t.stats.recordRequest(time.Now(), t.client, "local", t.model, 1)
		t.stats.recordFailure(time.Now(), t.client, "local", t.model, errCode)
		return
	}
	if t.status >= 400 {
		t.stats.recordRequest(time.Now(), t.client, "local", t.model, 1)
		t.stats.recordFailure(time.Now(), t.client, "local", t.model, "engine_inference_failed")
		return
	}
	t.stats.recordRequest(time.Now(), t.client, "local", t.model, 1)
	t.stats.recordSuccess(time.Now(), t.client, "local", t.model, t.source, time.Since(t.started).Milliseconds(), false)
}

func (a *App) recordStatProxyFailure(r *http.Request, model string, err error) {
	if r == nil || r.URL.Path != "/v1/chat/completions" {
		return
	}
	code := "engine_connection_failed"
	if err != nil && strings.TrimSpace(err.Error()) != "" {
		code = err.Error()
	}
	a.root().ensureStats().recordFailure(time.Now(), a.statsClientFromRequest(r), "local", model, code)
}

func (a *App) statsHandler(w http.ResponseWriter, r *http.Request) {
	if !a.isAdminRequest(r) {
		fail(w, 401, "invalid_token")
		return
	}
	window := strings.TrimSpace(r.URL.Query().Get("window"))
	if _, _, _, ok := resolveStatsWindowBounds(time.Now(), window); !ok {
		fail(w, 400, "invalid_request")
		return
	}
	root := a.root()
	root.mu.Lock()
	chLabels := make(map[string]string, len(root.config.Channels))
	for _, ch := range root.config.Channels {
		chLabels[ch.ID] = ch.Label
	}
	root.mu.Unlock()
	grantLabels := root.clientGrantLabels()
	resp := root.ensureStats().query(time.Now(), window, chLabels, grantLabels)
	writeJSON(w, 200, resp)
}
