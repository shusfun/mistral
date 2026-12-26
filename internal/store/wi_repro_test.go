package store

import (
	"encoding/json"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestWI_CacheScopeStatLastWrittenAt(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "wi_cache_stats.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	base := "cloud:ch_wi:gpt-4o:p1"
	before := time.Now().UTC().Add(-2 * time.Second)
	if err := st.EnqueueModelCache([]ModelCacheEntry{
		{Source: "hello", Translation: "你好", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	if err := st.EnqueueModelCache([]ModelCacheEntry{
		{Source: "world", Translation: "世界", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base + "-g111111111111"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	after := time.Now().UTC().Add(2 * time.Second)

	stats, err := st.CacheStats()
	if err != nil {
		t.Fatal(err)
	}
	if len(stats.Scopes) != 1 {
		t.Fatalf("expected 1 merged scope, got %+v", stats.Scopes)
	}
	raw, err := json.Marshal(stats.Scopes[0])
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	tsStr, ok := m["last_written_at"].(string)
	if !ok || tsStr == "" {
		t.Fatalf("expected non-empty last_written_at RFC3339 field, got json=%s", string(raw))
	}
	ts, err := time.Parse(time.RFC3339, tsStr)
	if err != nil {
		t.Fatalf("invalid RFC3339 last_written_at %q: %v", tsStr, err)
	}
	if ts.Before(before) || ts.After(after) {
		t.Fatalf("last_written_at %s outside expected [%s, %s]", ts, before, after)
	}
}

func TestWI_UsageSummaryConcurrentFlushNoDroppedToday(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "wi_usage.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// Seed 15 cloud requests from yesterday directly in daily_usage (simulating previous day history).
	yesterday := localTodayKey(time.Now().AddDate(0, 0, -1))
	if _, err := st.db.Exec(
		`INSERT INTO daily_usage(day, bucket_key, channel, requests, retry_requests, prompt_tokens, completion_tokens, chars, estimated_requests)
		 VALUES(?, 'cloud:gpt-4o', 'cloud', 15, 0, 1500, 750, 300, 0)`,
		yesterday,
	); err != nil {
		t.Fatal(err)
	}

	// Verify baseline: yesterday=15, today=0.
	base, err := st.UsageSummary()
	if err != nil {
		t.Fatal(err)
	}
	if base.TotalCloudRequests != 15 || base.TodayCloudRequests != 0 {
		t.Fatalf("unexpected baseline: today=%d total=%d", base.TodayCloudRequests, base.TotalCloudRequests)
	}

	// Race RecordUsage + flushUsage + UsageSummary: today count must NEVER drop below what was recorded before the read.
	var expectedToday int64
	for i := 1; i <= 200; i++ {
		if err := st.RecordUsage(UsageAttempt{
			Channel:          "cloud",
			ModelKey:         "gpt-4o",
			PromptTokens:     10,
			CompletionTokens: 5,
			Chars:            10,
		}); err != nil {
			t.Fatal(err)
		}
		expectedToday++

		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			_ = st.flushUsage()
		}()
		var sum UsageStoreView
		var sumErr error
		go func() {
			defer wg.Done()
			sum, sumErr = st.UsageSummary()
		}()
		wg.Wait()
		if sumErr != nil {
			t.Fatal(sumErr)
		}
		if sum.TodayCloudRequests != expectedToday || sum.TotalCloudRequests != 15+expectedToday {
			t.Fatalf("iter %d: UsageSummary dropped in-flight usage during flush! got today=%d total=%d, want today=%d total=%d",
				i, sum.TodayCloudRequests, sum.TotalCloudRequests, expectedToday, 15+expectedToday)
		}
	}
}

func TestWI_UsageFixedClockTimezoneAndMidnight(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "wi_usage_clock.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// Pick a timestamp whose local date is guaranteed to be today in time.Local
	// (23:30 local on 2026-12-26) and verify RecordUsage -> flushUsage -> UsageSummary agree.
	day1 := time.Date(2026, 12, 26, 23, 30, 0, 0, time.Local)
	st.usageNow = func() time.Time { return day1 }

	for i := 0; i < 15; i++ {
		if err := st.RecordUsage(UsageAttempt{
			Channel:          "cloud",
			ModelKey:         "gpt-4o",
			PromptTokens:     10,
			CompletionTokens: 5,
			Chars:            12,
		}); err != nil {
			t.Fatal(err)
		}
	}
	if err := st.flushUsage(); err != nil {
		t.Fatal(err)
	}

	sameDay, err := st.UsageSummary()
	if err != nil {
		t.Fatal(err)
	}
	if sameDay.TodayCloudRequests != 15 || sameDay.TotalCloudRequests != 15 || sameDay.TodayCloudTokens != 225 {
		t.Fatalf("same-day mismatch: today=%d total=%d tokens=%d", sameDay.TodayCloudRequests, sameDay.TotalCloudRequests, sameDay.TodayCloudTokens)
	}

	// Crossing local midnight (00:05 next local day): today=0, total=15 is expected rollover.
	day2 := time.Date(2026, 12, 27, 0, 5, 0, 0, time.Local)
	st.usageNow = func() time.Time { return day2 }
	nextDay, err := st.UsageSummary()
	if err != nil {
		t.Fatal(err)
	}
	if nextDay.TodayCloudRequests != 0 || nextDay.TotalCloudRequests != 15 {
		t.Fatalf("next-day rollover mismatch: today=%d total=%d", nextDay.TodayCloudRequests, nextDay.TotalCloudRequests)
	}
}
