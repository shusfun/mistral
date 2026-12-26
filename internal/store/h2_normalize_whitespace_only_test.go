package store

import (
	"context"
	"path/filepath"
	"testing"
)

// Normalized and template matching may only ignore whitespace differences.
// Case ("US" vs "us") and punctuation ("Delete" vs "Delete?") can change the
// meaning or the punctuation of the translation, so they must not match.
func TestH2NormalizationIgnoresOnlyWhitespace(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), h2StrictValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	scope := "cloud:ch_alpha:model-a:policy1"
	entries := []ModelCacheEntry{
		{Source: "Delete the file", Translation: "删除文件"},
		{Source: "Ship it to US", Translation: "把它运到美国"},
		{Source: "Ran 23 tests in 4.7s", Translation: "在 4.7s 内运行了 23 个测试"},
	}
	for i := range entries {
		entries[i].SourceLang, entries[i].TargetLang = "en", "zh-CN"
		entries[i].Channel, entries[i].Scope = "cloud", scope
	}
	if err := st.EnqueueModelCache(entries); err != nil {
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

	for _, src := range []string{"Delete the file?", "Ship it to us", "ran 12 tests in 1.2s", "Ran 12 tests in 1.2s?"} {
		if got := lookup(src); got != nil {
			t.Errorf("%q must not reuse a cached translation, got %q", src, *got)
		}
	}
	if got := lookup("  Delete   the file "); got == nil || *got != "删除文件" {
		t.Errorf("whitespace-only difference should hit, got %v", got)
	}
	if got := lookup("Ran 12 tests in 1.2s"); got == nil || *got != "在 1.2s 内运行了 12 个测试" {
		t.Errorf("slot-only difference should hit the template, got %v", got)
	}
}
