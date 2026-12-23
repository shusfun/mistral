package store

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

func TestCacheStatsBoundsEmptyScopesAndLowercaseErrors(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// 1. SaveRevision returns lowercase invalid_translation and enforces 8000 rune limit.
	if _, _, err := st.SaveRevision(RevisionEntry{Source: "hello", Translation: ""}); err == nil || err.Error() != "invalid_translation" {
		t.Fatalf("SaveRevision invalid translation want lowercase invalid_translation, got %v", err)
	}
	if _, _, err := st.SaveRevision(RevisionEntry{Source: strings.Repeat("中", 8001), Translation: "太长"}); err == nil || err.Error() != "translation_segment_too_long" {
		t.Fatalf("SaveRevision >8000 runes want translation_segment_too_long, got %v", err)
	}

	// 2. Empty scope (0 entries) must NOT appear in CacheStats().Scopes, while global lookups/hits remain.
	scMiss := "cloud:ch_empty:gpt-4o:policy1"
	_, err = st.LookupBatch(context.Background(), []LookupItem{
		{Source: "never cached", SourceLang: "en", TargetLang: "zh-CN", Domain: "*"},
	}, LookupOptions{Scopes: []string{scMiss}})
	if err != nil {
		t.Fatal(err)
	}
	stats, err := st.CacheStats()
	if err != nil {
		t.Fatal(err)
	}
	for _, sc := range stats.Scopes {
		if sc.Entries == 0 {
			t.Fatalf("CacheStats must not return empty scope with 0 entries: %+v", sc)
		}
	}
	if st.Status().Lookups != 1 {
		t.Fatalf("global lookups counter must be preserved, got %d", st.Status().Lookups)
	}

	// 3. cacheStats map must be bounded.
	for i := 0; i < 400; i++ {
		st.recordScopeStat(fmt.Sprintf("cloud:ch_%d:model:p", i), false)
	}
	st.mu.Lock()
	n := len(st.cacheStats)
	st.mu.Unlock()
	if n > 256 {
		t.Fatalf("cacheStats grew unbounded: got %d > 256", n)
	}

	// 4. ClearCache removes corresponding cacheStats entries.
	scKeep := "cloud:ch_keep:gpt-4o:p"
	_ = st.EnqueueModelCache([]ModelCacheEntry{{
		Source: "cached item", Translation: "已缓存", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: scKeep,
	}})
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	st.recordScopeStat(scKeep, true)
	if _, _, err := st.ClearCache(ClearCacheOpts{RouteID: "ch_keep"}); err != nil {
		t.Fatal(err)
	}
	st.mu.Lock()
	_, stillPresent := st.cacheStats[scKeep]
	st.mu.Unlock()
	if stillPresent {
		t.Fatalf("ClearCache must remove cleared scope from cacheStats")
	}
}
