package store

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestCacheLRUEvictionAndIdleZeroWrites(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// Memory LRU caps must stay unchanged (hot=8MiB, decoded=16MiB).
	if st.HotMaxBytes() != 8*MiB {
		t.Fatalf("expected hot LRU max 8MiB, got %d", st.HotMaxBytes())
	}
	if st.DecodedMaxBytes() != 16*MiB {
		t.Fatalf("expected decoded LRU max 16MiB, got %d", st.DecodedMaxBytes())
	}

	// Lower budget internally so tiny test blocks trigger eviction deterministically.
	scope := "cloud:ch_lru:gpt-4o-mini:policy1"
	st.mu.Lock()
	st.flushInterval = 15 * time.Millisecond
	st.mu.Unlock()

	// Insert block A (older) and block B (newer) as separate flushed blocks.
	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source:      "Older block A " + strings.Repeat("alpha ", 120),
		Translation: "旧块A " + strings.Repeat("甲", 120),
		SourceLang:  "en",
		TargetLang:  "zh-CN",
		Channel:     "cloud",
		Scope:       scope,
	}}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source:      "Newer block B " + strings.Repeat("beta ", 120),
		Translation: "新块B " + strings.Repeat("乙", 120),
		SourceLang:  "en",
		TargetLang:  "zh-CN",
		Channel:     "cloud",
		Scope:       scope,
	}}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	// Record baseline writes, then hit block A repeatedly and wait multiple flush cycles with zero new entries.
	writesBeforeIdle := st.WriteCount()
	srcA := "Older block A " + strings.Repeat("alpha ", 120)
	srcB := "Newer block B " + strings.Repeat("beta ", 120)
	resA, err := st.LookupBatch(context.Background(), []LookupItem{{
		Source: srcA, SourceLang: "en", TargetLang: "zh-CN", Domain: "*",
	}}, LookupOptions{Scopes: []string{scope}})
	if err != nil || resA.Hits != 1 {
		t.Fatalf("expected hit on older block A, got %+v err=%v", resA, err)
	}

	// Call Flush() directly N times plus wait > 4 idle flush intervals.
	for i := 0; i < 5; i++ {
		if err := st.Flush(); err != nil {
			t.Fatal(err)
		}
		time.Sleep(25 * time.Millisecond)
	}
	if got := st.WriteCount(); got != writesBeforeIdle {
		t.Fatalf("expected 0 writes during idle flush cycles, before=%d after=%d", writesBeforeIdle, got)
	}

	// Measure total bytes of the 2 blocks, set budget just below 2 blocks + 1 incoming block so exactly 1 victim is evicted.
	var totalBytes int64
	if err := st.db.QueryRow(`SELECT COALESCE(SUM(bytes), 0) FROM model_blocks`).Scan(&totalBytes); err != nil {
		t.Fatal(err)
	}
	st.mu.Lock()
	st.budgetBytes = totalBytes
	st.mu.Unlock()

	// Insert block C smaller than both A and B; block B (unhit, lower used_seq) MUST be evicted while block A (hit, higher used_seq) survives!
	srcC := "Newest block C"
	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source:      srcC,
		Translation: "新块C",
		SourceLang:  "en",
		TargetLang:  "zh-CN",
		Channel:     "cloud",
		Scope:       scope,
	}}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	check, err := st.LookupBatch(context.Background(), []LookupItem{
		{Source: srcA, SourceLang: "en", TargetLang: "zh-CN", Domain: "*"},
		{Source: srcB, SourceLang: "en", TargetLang: "zh-CN", Domain: "*"},
		{Source: srcC, SourceLang: "en", TargetLang: "zh-CN", Domain: "*"},
	}, LookupOptions{Scopes: []string{scope}})
	if err != nil {
		t.Fatal(err)
	}
	if check.Translations[0] == nil {
		t.Fatalf("expected recently-hit older block A to survive LRU eviction, got sources=%v", check.Sources)
	}
	if check.Translations[1] != nil {
		t.Fatalf("expected unhit block B to be evicted before hit block A, got sources=%v", check.Sources)
	}
	if check.Translations[2] == nil {
		t.Fatalf("expected newly inserted block C to remain present, got sources=%v", check.Sources)
	}
}

func TestOrderedScopesFallbackAnyAndClearCache(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	sc1 := "cloud:ch_11111111:gpt-4o:policy1"
	sc2 := "cloud:ch_22222222:claude-3:policy1"
	scOld := "cloud:chat:old.example.com:legacy-model:policy1"

	_ = st.EnqueueModelCache([]ModelCacheEntry{
		{Source: "Shared sentence", Translation: "渠道二译文", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: sc2},
		{Source: "Shared sentence", Translation: "渠道一译文", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: sc1},
		{Source: "Legacy only sentence", Translation: "旧缓存译文", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: scOld},
	})
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	// Route order [sc2, sc1] must return sc2's translation.
	res, err := st.LookupBatch(context.Background(), []LookupItem{
		{Source: "Shared sentence", SourceLang: "en", TargetLang: "zh-CN", Domain: "*"},
	}, LookupOptions{Scopes: []string{sc2, sc1}})
	if err != nil || res.Hits != 1 || *res.Translations[0] != "渠道二译文" {
		t.Fatalf("expected sc2 to win in order [sc2, sc1], got %+v err=%v", res, err)
	}

	// Route order [sc1, sc2] must return sc1's translation.
	res2, err := st.LookupBatch(context.Background(), []LookupItem{
		{Source: "Shared sentence", SourceLang: "en", TargetLang: "zh-CN", Domain: "*"},
	}, LookupOptions{Scopes: []string{sc1, sc2}})
	if err != nil || res2.Hits != 1 || *res2.Translations[0] != "渠道一译文" {
		t.Fatalf("expected sc1 to win in order [sc1, sc2], got %+v err=%v", res2, err)
	}

	// cache_fallback_any = false misses legacy scope; true hits with source "cache_fallback".
	miss, _ := st.LookupBatch(context.Background(), []LookupItem{
		{Source: "Legacy only sentence", SourceLang: "en", TargetLang: "zh-CN", Domain: "*"},
	}, LookupOptions{Scopes: []string{sc1, sc2}, FallbackAny: false})
	if miss.Hits != 0 || miss.Sources[0] != "miss" {
		t.Fatalf("expected miss when FallbackAny=false, got %+v", miss)
	}
	hitFb, _ := st.LookupBatch(context.Background(), []LookupItem{
		{Source: "Legacy only sentence", SourceLang: "en", TargetLang: "zh-CN", Domain: "*"},
	}, LookupOptions{Scopes: []string{sc1, sc2}, FallbackAny: true})
	if hitFb.Hits != 1 || hitFb.Sources[0] != "cache_fallback" || *hitFb.Translations[0] != "旧缓存译文" {
		t.Fatalf("expected cache_fallback hit when FallbackAny=true, got %+v", hitFb)
	}

	// MigrateLegacyScopes moves scOld -> sc2.
	moved, err := st.MigrateLegacyScopes([]LegacyScopeMapping{{OldScope: scOld, NewScope: sc2}})
	if err != nil || moved != 1 {
		t.Fatalf("expected 1 migrated row, got moved=%d err=%v", moved, err)
	}
	hitMigrated, _ := st.LookupBatch(context.Background(), []LookupItem{
		{Source: "Legacy only sentence", SourceLang: "en", TargetLang: "zh-CN", Domain: "*"},
	}, LookupOptions{Scopes: []string{sc2}, FallbackAny: false})
	if hitMigrated.Hits != 1 || hitMigrated.Sources[0] != "cloud-cache" {
		t.Fatalf("expected migrated entry in sc2, got %+v", hitMigrated)
	}

	// ClearCache validation: 0 or >1 flags rejected.
	if _, _, err := st.ClearCache(ClearCacheOpts{}); err == nil {
		t.Fatal("expected error when no clear target set")
	}
	if _, _, err := st.ClearCache(ClearCacheOpts{All: true, Scope: sc1}); err == nil {
		t.Fatal("expected error when multiple clear targets set")
	}

	// Clear by route_id must NOT run VACUUM and must only remove ch_11111111.
	cleared, vac, err := st.ClearCache(ClearCacheOpts{RouteID: "ch_11111111"})
	if err != nil || vac || cleared != 1 {
		t.Fatalf("expected cleared=1 vacuumed=false, got cleared=%d vac=%v err=%v", cleared, vac, err)
	}
	// Clear all runs VACUUM.
	clearedAll, vacAll, err := st.ClearCache(ClearCacheOpts{All: true})
	if err != nil || !vacAll || clearedAll == 0 {
		t.Fatalf("expected clearedAll>0 vacuumed=true, got cleared=%d vac=%v err=%v", clearedAll, vacAll, err)
	}
}
