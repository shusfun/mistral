package app

import (
	"math"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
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
	TS                string `json:"ts"`
	ClientType        string `json:"client_type"` // t3pt|extension|manager|api|curate
	ClientLabel       string `json:"client_label"`
	RouteID           string `json:"route_id"`
	Model             string `json:"model"`
	SourceKind        string `json:"source_kind"` // cloud|local|cache|cache-template|term|verbatim|deepl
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
