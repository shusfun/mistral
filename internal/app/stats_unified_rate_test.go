package app

import (
	"context"
	"encoding/json"
	"math"
	"reflect"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

func TestUnifiedRateOverviewLiveHasContractFields(t *testing.T) {
	a := fixtureApp(t)
	w := request(t, a, "GET", "/api/v1/overview/live", "", true)
	if w.Code != 200 {
		t.Fatalf("expected 200 from /api/v1/overview/live, got %d %s", w.Code, w.Body.String())
	}
	var raw map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatalf("decode /api/v1/overview/live failed: %v", err)
	}
	for _, field := range []string{"since_start", "window_1h"} {
		if _, ok := raw[field]; !ok {
			t.Fatalf("expected /api/v1/overview/live JSON to contain %q, got keys=%v body=%s", field, mapKeys(raw), w.Body.String())
		}
	}
}

func mapKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	return keys
}

func seedUnifiedRateFixture(s *translationStats, now time.Time) {
	c := statsClient{Key: "manager", Type: "manager", ID: "manager"}
	for i := 0; i < 25; i++ {
		s.recordSuccess(now, c, "local", "m", "hello", 12, false)
	}
	for i := 0; i < 5; i++ {
		s.recordFailure(now, c, "local", "m", "timeout")
	}
	for i := 0; i < 10; i++ {
		s.recordCacheHit(now, c, "cache", "m", "cached")
	}
	for i := 0; i < 3; i++ {
		s.recordTerm(now, c, "term")
	}
	for i := 0; i < 2; i++ {
		s.recordVerbatim(now, c, "code")
	}
	for i := 0; i < 7; i++ {
		s.recordRequest(now, c, "local", "m", 1)
	}
}

func TestUnifiedRateCountsAndRates(t *testing.T) {
	var nilStats *translationStats
	if got := nilStats.sinceStartSnapshot(); got != (TranslationSinceStart{}) {
		t.Fatalf("nil sinceStartSnapshot = %+v, want zero value", got)
	}
	if got := nilStats.window1hSnapshot(time.Now().UTC()); got != (TranslationWindow{}) {
		t.Fatalf("nil window1hSnapshot = %+v, want zero value", got)
	}

	s := newTranslationStats()
	now := time.Unix(1700000400, 0).UTC()
	seedUnifiedRateFixture(s, now)

	want := TranslationWindow{
		Segments:  45,
		Successes: 25,
		Failures:  5,
		CacheHits: 10,
	}
	since := s.sinceStartSnapshot()
	if since.TranslationWindow != want {
		t.Fatalf("since_start = %+v, want %+v", since.TranslationWindow, want)
	}
	if _, err := time.Parse(time.RFC3339, since.StartedAt); err != nil {
		t.Fatalf("since_start.started_at = %q is not valid RFC3339: %v", since.StartedAt, err)
	}
	win1h := s.window1hSnapshot(now)
	if win1h != want {
		t.Fatalf("window_1h = %+v, want %+v", win1h, want)
	}

	hitRate := float64(since.CacheHits) / float64(since.Segments)
	successRate := float64(win1h.Segments-win1h.Failures) / float64(win1h.Segments)
	if math.Abs(hitRate-10.0/45.0) > 1e-12 {
		t.Fatalf("hitRate = %v, want %v", hitRate, 10.0/45.0)
	}
	if math.Abs(successRate-40.0/45.0) > 1e-12 {
		t.Fatalf("successRate = %v, want %v", successRate, 40.0/45.0)
	}
}

func TestUnifiedRateOverviewLiveMatchesMethodsAndIgnoresStoreCache(t *testing.T) {
	a := fixtureApp(t)
	stats := a.ensureStats()
	now := time.Now().UTC()
	seedUnifiedRateFixture(stats, now)

	wantSince := stats.sinceStartSnapshot()
	want1h := stats.window1hSnapshot(now)

	fetch := func() LiveSnapshot {
		t.Helper()
		w := request(t, a, "GET", "/api/v1/overview/live", "", true)
		if w.Code != 200 {
			t.Fatalf("GET /api/v1/overview/live status=%d body=%s", w.Code, w.Body.String())
		}
		var snap LiveSnapshot
		if err := json.Unmarshal(w.Body.Bytes(), &snap); err != nil {
			t.Fatalf("unmarshal live snapshot: %v", err)
		}
		return snap
	}

	snap1 := fetch()
	if snap1.SinceStart != wantSince {
		t.Fatalf("live since_start = %+v, want %+v", snap1.SinceStart, wantSince)
	}
	if snap1.Window1h != want1h {
		t.Fatalf("live window_1h = %+v, want %+v", snap1.Window1h, want1h)
	}

	// Mutate store_cache lookups/hits directly via the store; unified rates must not change.
	st := a.ensureTranslationStore()
	if _, _, err := st.SaveRevision(store.RevisionEntry{
		Source:      "unified-rate-cache-probe",
		Translation: "统一口径缓存探针",
		SourceLang:  "en",
		TargetLang:  "zh-CN",
	}); err != nil {
		t.Fatalf("SaveRevision failed: %v", err)
	}
	if _, err := st.LookupBatch(context.Background(), []store.LookupItem{
		{Source: "unified-rate-cache-probe", SourceLang: "en", TargetLang: "zh-CN"},
		{Source: "unified-rate-cache-miss", SourceLang: "en", TargetLang: "zh-CN"},
	}, store.LookupOptions{}); err != nil {
		t.Fatalf("LookupBatch failed: %v", err)
	}

	snap2 := fetch()
	if snap2.StoreCache.Lookups <= snap1.StoreCache.Lookups || snap2.StoreCache.Hits <= snap1.StoreCache.Hits {
		t.Fatalf("expected store_cache counters to increase: before=%+v after=%+v", snap1.StoreCache, snap2.StoreCache)
	}
	if snap2.SinceStart != snap1.SinceStart || snap2.Window1h != snap1.Window1h {
		t.Fatalf("store_cache mutation affected unified rates: before=(%+v,%+v) after=(%+v,%+v)",
			snap1.SinceStart, snap1.Window1h, snap2.SinceStart, snap2.Window1h)
	}
	hitRate1 := float64(snap1.SinceStart.CacheHits) / float64(snap1.SinceStart.Segments)
	hitRate2 := float64(snap2.SinceStart.CacheHits) / float64(snap2.SinceStart.Segments)
	if hitRate1 != hitRate2 {
		t.Fatalf("hitRate changed after store_cache mutation: %v -> %v", hitRate1, hitRate2)
	}
}

func TestUnifiedRateWindow1hBoundaries(t *testing.T) {
	s := newTranslationStats()
	now := time.Unix(1700004000, 0).UTC()
	c := statsClient{Key: "manager", Type: "manager", ID: "manager"}

	s.recordSuccess(now.Add(-61*time.Minute), c, "local", "m", "old", 10, false)
	s.recordFailure(now.Add(-60*time.Minute), c, "local", "m", "edge")
	s.recordCacheHit(now.Add(-59*time.Minute), c, "cache", "m", "in")

	since := s.sinceStartSnapshot()
	if since.Segments != 3 || since.Successes != 1 || since.Failures != 1 || since.CacheHits != 1 {
		t.Fatalf("since_start = %+v, want seg=3 succ=1 fail=1 hit=1", since.TranslationWindow)
	}
	win1h := s.window1hSnapshot(now)
	if win1h.Segments != 1 || win1h.Successes != 0 || win1h.Failures != 0 || win1h.CacheHits != 1 {
		t.Fatalf("window_1h = %+v, want seg=1 succ=0 fail=0 hit=1", win1h)
	}
}

func TestUnifiedRateLoadFromStoreExcludesHistory(t *testing.T) {
	a := fixtureApp(t)
	st := a.ensureTranslationStore()
	now := time.Now().UTC()
	hourUnix := now.Truncate(time.Hour).Unix()
	if err := st.SaveHourlyStats([]int64{hourUnix}, []store.HourlyStatRow{{
		HourUnix:     hourUnix,
		ClientKey:    "manager",
		ClientType:   "manager",
		ClientID:     "manager",
		RouteID:      "local",
		Model:        "m",
		SuccessCount: 12,
		FailureCount: 3,
		CacheHits:    5,
	}}, hourUnix-3600); err != nil {
		t.Fatalf("SaveHourlyStats failed: %v", err)
	}

	s := newTranslationStats()
	s.loadFromStore(st, now)

	if s.bucketCount() == 0 {
		t.Fatal("expected loadFromStore to restore historical hourly bucket")
	}
	if got := s.sinceStartSnapshot(); got.Segments != 0 {
		t.Fatalf("expected since_start.segments == 0 after loadFromStore, got %+v", got)
	}
	if got := s.window1hSnapshot(now); got.Segments != 0 {
		t.Fatalf("expected window_1h.segments == 0 after loadFromStore, got %+v", got)
	}
}

func TestUnifiedRateNextWindowExpiryIncludesMinuteBuckets(t *testing.T) {
	s := newTranslationStats()
	now := time.Unix(1700004000, 30).UTC()
	c := statsClient{Key: "manager", Type: "manager", ID: "manager"}

	if _, ok := s.nextWindowExpiry(now); ok {
		t.Fatal("expected false when all buckets are empty")
	}

	at30mAgo := now.Add(-30 * time.Minute)
	s.recordSuccess(at30mAgo, c, "local", "m", "hi", 10, false)
	wantMinEdge := time.Unix((at30mAgo.Unix()/60+liveWindowMinutes)*60, 0).UTC()

	got, ok := s.nextWindowExpiry(now)
	if !ok || !got.Equal(wantMinEdge) {
		t.Fatalf("nextWindowExpiry(30m ago) = (%v, %v), want (%v, true)", got, ok, wantMinEdge)
	}

	// Add a recent second bucket; expiry must pick the earlier 1m edge.
	at59sAgo := time.Unix(now.Unix()-59, 0).UTC()
	s.recordSuccess(at59sAgo, c, "local", "m", "recent", 10, false)
	wantSecEdge := time.Unix(at59sAgo.Unix()+liveWindowSeconds, 0).UTC()
	got, ok = s.nextWindowExpiry(now)
	if !ok || !got.Equal(wantSecEdge) {
		t.Fatalf("nextWindowExpiry(sec+min) = (%v, %v), want earlier sec edge (%v, true)", got, ok, wantSecEdge)
	}

	// Only an expired minute bucket (>60m ago) must return false.
	s2 := newTranslationStats()
	s2.recordSuccess(now.Add(-61*time.Minute), c, "local", "m", "old", 10, false)
	if got, ok := s2.nextWindowExpiry(now); ok {
		t.Fatalf("expected false for expired minute bucket, got %v", got)
	}
}

func TestUnifiedRateMinuteBucketsBoundedArray(t *testing.T) {
	rt := reflect.TypeOf(translationStats{})
	field, ok := rt.FieldByName("minuteBuckets")
	if !ok {
		t.Fatal("translationStats missing minuteBuckets field")
	}
	if field.Type.Kind() != reflect.Array {
		t.Fatalf("minuteBuckets kind = %v, want fixed reflect.Array", field.Type.Kind())
	}
	if field.Type.Len() != liveWindowMinutes {
		t.Fatalf("minuteBuckets len = %d, want %d", field.Type.Len(), liveWindowMinutes)
	}
}
