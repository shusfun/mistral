package store

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

// A bad cloud reply that already seeded a normalized index row and a template
// must not survive the one-time purge through those derived indexes.
func TestH1PurgeAlsoDropsDerivedNormAndTemplateRows(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), h2StrictValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	scope := "cloud:ch_alpha:model-a:policy1"
	bad := "Could you paste the 23 items from 4.7s again?"
	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source: "Ran 23 tests in 4.7s", Translation: bad,
		SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: scope,
	}}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	lookup := func(src string) *string {
		t.Helper()
		res, err := st.LookupBatch(context.Background(), []LookupItem{{
			Source: src, SourceLang: "en", TargetLang: "zh-CN", Domain: "*",
		}}, LookupOptions{Scopes: []string{scope}, FallbackAny: true})
		if err != nil {
			t.Fatal(err)
		}
		return res.Translations[0]
	}
	if lookup("Ran 12 tests in 1.2s") == nil {
		t.Fatal("precondition: bad entry should have seeded a template")
	}

	deleted, ran, err := st.PurgeBadCloudCache("test-v1", func(_, tr, _ string) bool {
		return strings.HasPrefix(tr, "Could you paste")
	})
	if err != nil || !ran || deleted != 1 {
		t.Fatalf("purge: deleted=%d ran=%v err=%v", deleted, ran, err)
	}
	for _, src := range []string{"Ran 23 tests in 4.7s", "ran 23 tests in 4.7s.", "Ran 12 tests in 1.2s"} {
		if got := lookup(src); got != nil {
			t.Fatalf("lookup %q after purge still returned %q", src, *got)
		}
	}
}
