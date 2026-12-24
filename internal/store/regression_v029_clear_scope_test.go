package store

import (
	"path/filepath"
	"testing"
)

func seedBaseAndGlossaryVariants(t *testing.T, st *Store, base string, variants []string) {
	t.Helper()
	entries := []ModelCacheEntry{
		{Source: "base text", Translation: "基础译文", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base},
	}
	for i, v := range variants {
		entries = append(entries, ModelCacheEntry{
			Source:      "variant text " + string(rune('a'+i)),
			Translation: "变体译文 " + string(rune('a'+i)),
			SourceLang:  "en",
			TargetLang:  "zh-CN",
			Channel:     "cloud",
			Scope:       v,
		})
	}
	if err := st.EnqueueModelCache(entries); err != nil {
		t.Fatalf("EnqueueModelCache: %v", err)
	}
	if err := st.Flush(); err != nil {
		t.Fatalf("Flush: %v", err)
	}
}

func TestRegressionV029ClearCacheBaseScopeAndGlossaryVariants(t *testing.T) {
	base := "cloud:ch_clear:gpt-4o:p1"
	variants := []string{
		base + "-g111111111111",
		base + "-g222222222222",
		base + "-g333333333333",
	}

	t.Run("base scope clears base and all glossary variants", func(t *testing.T) {
		st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		seedBaseAndGlossaryVariants(t, st, base, variants)
		st.recordScopeStat(base, true)
		st.recordScopeStat(variants[0], false)

		before, err := st.CacheStats()
		if err != nil {
			t.Fatal(err)
		}
		if len(before.Scopes) != 1 || before.Scopes[0].Scope != base || before.Scopes[0].Entries != 4 {
			t.Fatalf("unexpected initial CacheStats: %+v", before.Scopes)
		}

		deleted, _, err := st.ClearCache(ClearCacheOpts{Scope: base})
		if err != nil {
			t.Fatalf("ClearCache(base) error: %v", err)
		}
		if deleted != 4 {
			t.Fatalf("ClearCache(base) deleted = %d, want 4", deleted)
		}

		var remaining int
		if err := st.db.QueryRow(`SELECT COUNT(*) FROM model_cache`).Scan(&remaining); err != nil {
			t.Fatal(err)
		}
		if remaining != 0 {
			t.Fatalf("model_cache remaining = %d, want 0", remaining)
		}

		after, err := st.CacheStats()
		if err != nil {
			t.Fatal(err)
		}
		if len(after.Scopes) != 0 {
			t.Fatalf("expected CacheStats().Scopes to be empty, got %+v", after.Scopes)
		}
	})

	t.Run("exact glossary variant clears only that variant", func(t *testing.T) {
		st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		seedBaseAndGlossaryVariants(t, st, base, variants)

		deleted, _, err := st.ClearCache(ClearCacheOpts{Scope: variants[1]})
		if err != nil {
			t.Fatalf("ClearCache(variant) error: %v", err)
		}
		if deleted != 1 {
			t.Fatalf("ClearCache(variant) deleted = %d, want 1", deleted)
		}

		var targetCount int
		if err := st.db.QueryRow(`SELECT COUNT(*) FROM model_cache WHERE scope = ?`, variants[1]).Scan(&targetCount); err != nil {
			t.Fatal(err)
		}
		if targetCount != 0 {
			t.Fatalf("cleared variant %q still has %d entries", variants[1], targetCount)
		}

		after, err := st.CacheStats()
		if err != nil {
			t.Fatal(err)
		}
		if len(after.Scopes) != 1 || after.Scopes[0].Scope != base || after.Scopes[0].Entries != 3 {
			t.Fatalf("expected 3 remaining entries under %q, got %+v", base, after.Scopes)
		}
	})
}
