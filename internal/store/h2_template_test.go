package store

import (
	"bytes"
	"context"
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// Mirrors app.ValidTranslatedSegment placeholder/length checks for store-level tests.
var h2PlaceholderRe = regexp.MustCompile(`__QY\d+__`)

func h2StrictValidator(source, value string) bool {
	if strings.TrimSpace(value) == "" {
		return false
	}
	maxLen := utf8.RuneCountInString(source) * 12
	if maxLen < 4000 {
		maxLen = 4000
	}
	if utf8.RuneCountInString(value) >= maxLen {
		return false
	}
	srcPh := h2PlaceholderRe.FindAllString(source, -1)
	valPh := h2PlaceholderRe.FindAllString(value, -1)
	sort.Strings(srcPh)
	sort.Strings(valPh)
	return slices.Equal(srcPh, valPh)
}

func TestH2NormalizedHitTemplateHitAndLocalExcluded(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), h2StrictValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	cloudScope := "cloud:ch_alpha:model-a:policy1"
	localScope := "local:v1:sha_weights:policy1"

	if err := st.EnqueueModelCache([]ModelCacheEntry{
		{
			Source:      "  Hello   World!  ",
			Translation: "你好，世界！",
			SourceLang:  "en",
			TargetLang:  "zh-CN",
			Channel:     "cloud",
			Scope:       cloudScope,
		},
		{
			Source:      "Ran 23 tests in 4.7s",
			Translation: "在 4.7s 内运行了 23 个测试",
			SourceLang:  "en",
			TargetLang:  "zh-CN",
			Channel:     "cloud",
			Scope:       cloudScope,
		},
		{
			Source:      "Local 15 commits in repo",
			Translation: "本地 15 个承诺在仓库",
			SourceLang:  "en",
			TargetLang:  "zh-CN",
			Channel:     "local",
			Scope:       localScope,
		},
		{
			Source:      "Release v1.2.3 on 2026-04-05 for __QY0__",
			Translation: "在 2026-04-05 为 __QY0__ 发布 v1.2.3",
			SourceLang:  "en",
			TargetLang:  "zh-CN",
			Channel:     "cloud",
			Scope:       cloudScope,
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	// 1. Normalized hit: whitespace-only differences (case and punctuation are kept).
	normRes, err := st.LookupBatch(context.Background(), []LookupItem{{
		Source: "Hello World!", SourceLang: "en", TargetLang: "zh-CN", Domain: "*",
	}}, LookupOptions{Scopes: []string{cloudScope}})
	if err != nil {
		t.Fatal(err)
	}
	if normRes.Hits != 1 || normRes.Translations[0] == nil || *normRes.Translations[0] != "你好，世界！" {
		t.Fatalf("expected normalized hit, got hits=%d sources=%v tr=%v", normRes.Hits, normRes.Sources, normRes.Translations)
	}

	// 2. Template hit from cloud entry (num + duration).
	tplRes, err := st.LookupBatch(context.Background(), []LookupItem{{
		Source: "Ran 12 tests in 1.2s", SourceLang: "en", TargetLang: "zh-CN", Domain: "*",
	}}, LookupOptions{Scopes: []string{cloudScope}})
	if err != nil {
		t.Fatal(err)
	}
	if tplRes.Hits != 1 || tplRes.Translations[0] == nil || *tplRes.Translations[0] != "在 1.2s 内运行了 12 个测试" {
		t.Fatalf("expected template hit with backfilled slots, got hits=%d sources=%v tr=%v", tplRes.Hits, tplRes.Sources, tplRes.Translations)
	}
	if tplRes.Sources[0] != "cache-template" {
		t.Fatalf("expected source cache-template, got %q", tplRes.Sources[0])
	}

	// 3. Template hit with version + date numbers + __QY0__ placeholder.
	phRes, err := st.LookupBatch(context.Background(), []LookupItem{{
		Source: "Release v2.0.1 on 2027-08-09 for __QY3__", SourceLang: "en", TargetLang: "zh-CN", Domain: "*",
	}}, LookupOptions{Scopes: []string{cloudScope}})
	if err != nil {
		t.Fatal(err)
	}
	if phRes.Hits != 1 || phRes.Translations[0] == nil || *phRes.Translations[0] != "在 2027-08-09 为 __QY3__ 发布 v2.0.1" {
		t.Fatalf("expected placeholder+version+date template hit, got hits=%d sources=%v tr=%v", phRes.Hits, phRes.Sources, phRes.Translations)
	}
	if phRes.Sources[0] != "cache-template" {
		t.Fatalf("expected source cache-template, got %q", phRes.Sources[0])
	}

	// 4. Local scope entries must NEVER become template sources (even when local is queried directly).
	localTplRes, err := st.LookupBatch(context.Background(), []LookupItem{{
		Source: "Local 99 commits in repo", SourceLang: "en", TargetLang: "zh-CN", Domain: "*",
	}}, LookupOptions{Scopes: []string{localScope}, FallbackAny: true})
	if err != nil {
		t.Fatal(err)
	}
	if localTplRes.Hits != 0 || localTplRes.Sources[0] != "miss" {
		t.Fatalf("expected local entry NOT to seed templates, got hits=%d sources=%v tr=%v", localTplRes.Hits, localTplRes.Sources, localTplRes.Translations)
	}
}

func TestH2TemplateRejectedWhenValidatorFails(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), h2StrictValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	cloudScope := "cloud:ch_alpha:model-a:policy1"
	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source:      "Build finished in 3.5s for __QY0__",
		Translation: "构建耗时 3.5s，目标 __QY0__",
		SourceLang:  "en",
		TargetLang:  "zh-CN",
		Channel:     "cloud",
		Scope:       cloudScope,
	}}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	preCheck, err := st.LookupBatch(context.Background(), []LookupItem{{
		Source: "Build finished in 8.1s for __QY1__", SourceLang: "en", TargetLang: "zh-CN", Domain: "*",
	}}, LookupOptions{Scopes: []string{cloudScope}})
	if err != nil || preCheck.Hits != 1 || preCheck.Sources[0] != SourceCacheTemplate {
		t.Fatalf("expected template hit before failing validator, got %+v err=%v", preCheck, err)
	}

	// Swap validator to simulate post-backfill validation failure.
	st.mu.Lock()
	st.validator = func(_, _ string) bool { return false }
	st.mu.Unlock()

	res, err := st.LookupBatch(context.Background(), []LookupItem{{
		Source: "Build finished in 8.1s for __QY1__", SourceLang: "en", TargetLang: "zh-CN", Domain: "*",
	}}, LookupOptions{Scopes: []string{cloudScope}})
	if err != nil {
		t.Fatal(err)
	}
	if res.Hits != 0 || res.Sources[0] != "miss" {
		t.Fatalf("expected miss when filled template fails validator, got %+v", res)
	}
}

func TestH2TemplateEvictedWithModelCacheAndIdleZeroWrites(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), h2StrictValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	cloudScope := "cloud:ch_evict:model-a:policy1"
	st.mu.Lock()
	st.flushInterval = 15 * time.Millisecond
	st.mu.Unlock()

	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source:      "Completed 14 tasks in 2.4s " + strings.Repeat("padword ", 80),
		Translation: "在 2.4s 内完成了 14 个任务 " + strings.Repeat("填充", 80),
		SourceLang:  "en",
		TargetLang:  "zh-CN",
		Channel:     "cloud",
		Scope:       cloudScope,
	}}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	writesBeforeIdle := st.WriteCount()
	// Template hit must cause zero DB writes during idle cycles.
	res, err := st.LookupBatch(context.Background(), []LookupItem{{
		Source: "Completed 5 tasks in 0.9s " + strings.Repeat("padword ", 80), SourceLang: "en", TargetLang: "zh-CN", Domain: "*",
	}}, LookupOptions{Scopes: []string{cloudScope}})
	if err != nil || res.Hits != 1 || res.Sources[0] != "cache-template" {
		t.Fatalf("expected template hit before eviction, got %+v err=%v", res, err)
	}
	for i := 0; i < 4; i++ {
		if err := st.Flush(); err != nil {
			t.Fatal(err)
		}
		time.Sleep(25 * time.Millisecond)
	}
	if got := st.WriteCount(); got != writesBeforeIdle {
		t.Fatalf("expected zero DB writes on idle template hit, before=%d after=%d", writesBeforeIdle, got)
	}

	// Lower budget so the next flushed entry evicts the first block and its template index row.
	var totalBytes int64
	if err := st.db.QueryRow(`SELECT COALESCE(SUM(bytes), 0) FROM model_blocks`).Scan(&totalBytes); err != nil {
		t.Fatal(err)
	}
	st.mu.Lock()
	st.budgetBytes = totalBytes
	st.mu.Unlock()

	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source:      "Fresh unrelated sentence for eviction.",
		Translation: "用于触发淘汰的新句子。",
		SourceLang:  "en",
		TargetLang:  "zh-CN",
		Channel:     "cloud",
		Scope:       cloudScope,
	}}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	afterEvict, err := st.LookupBatch(context.Background(), []LookupItem{{
		Source: "Completed 5 tasks in 0.9s " + strings.Repeat("padword ", 80), SourceLang: "en", TargetLang: "zh-CN", Domain: "*",
	}}, LookupOptions{Scopes: []string{cloudScope}})
	if err != nil {
		t.Fatal(err)
	}
	if afterEvict.Hits != 0 || afterEvict.Sources[0] != "miss" {
		t.Fatalf("expected evicted template to miss, got %+v", afterEvict)
	}
}

func TestH2SlotExtractBackfillAndInjectionSafety(t *testing.T) {
	// Pure slot without prose must not become a template.
	if _, _, ok := extractCacheTemplate("4.7s", "4.7s"); ok {
		t.Fatal("expected pure-slot source rejected")
	}
	// Localized unit where slot value disappears verbatim must not become a template.
	if _, _, ok := extractCacheTemplate("Waited 4.7s before retry", "重试前等待了 4.7 秒"); ok {
		t.Fatal("expected non-verbatim unit translation rejected")
	}
	// Valid version, path, URL, code identifier, and number extraction + backfill.
	tpl, tt, ok := extractCacheTemplate(
		"Loaded v1.2.3 from internal/app/channels.go with retryCount and 42 items",
		"从 internal/app/channels.go 加载了 v1.2.3（含 retryCount 与 42 项）",
	)
	if !ok {
		t.Fatal("expected template extraction success")
	}
	queryTpl, vals := templatize("Loaded v2.0.0 from internal/store/template.go with maxRetries and 9 items")
	if queryTpl != tpl {
		t.Fatalf("template mismatch: got %q want %q", queryTpl, tpl)
	}
	filled, ok := fillTemplate(tt, vals)
	if !ok {
		t.Fatal("expected fillTemplate success")
	}
	want := "从 internal/store/template.go 加载了 v2.0.0（含 maxRetries 与 9 项）"
	if filled != want {
		t.Fatalf("filled mismatch: got %q want %q", filled, want)
	}

	// Injection safety: slot value containing another slot token must NOT be re-expanded.
	safeFilled, ok := fillTemplate("共 {{S0:NUM}} 项，耗时 {{S1:DUR}}", []slotVal{
		{kind: "NUM", value: "{{S1:DUR}}"},
		{kind: "DUR", value: "9.9s"},
	})
	if !ok || safeFilled != "共 {{S1:DUR}} 项，耗时 9.9s" {
		t.Fatalf("expected single-pass fill without re-expansion, got ok=%v %q", ok, safeFilled)
	}

	// Extension point: local is untrusted, cloud is trusted.
	if got := TemplateTrustForModelEntry("local", "local:v1:abc"); got != TemplateTrustNone {
		t.Fatalf("expected local untrusted, got %q", got)
	}
	if got := TemplateTrustForModelEntry("cloud", "cloud:ch_1:m:p"); got != TemplateTrustCloud {
		t.Fatalf("expected cloud trusted, got %q", got)
	}
}

func TestH2PackTemplateSeedingAndCleanup(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), h2StrictValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	packBytes := makePackContainer(t, "h2-pack", 1, nil, "full", "en", "zh-CN", "https://example.com", []BlockRecord{
		{Source: "Synced 10 records in 2.5s", Translation: "在 2.5s 内同步了 10 条记录"},
	})
	if _, err := st.ImportPackReader(bytes.NewReader(packBytes), "https://example.com/pack", "trace-h2"); err != nil {
		t.Fatal(err)
	}

	// Matching domain hits pack template.
	hit, err := st.LookupBatch(context.Background(), []LookupItem{{
		Source: "Synced 44 records in 7.1s", SourceLang: "en", TargetLang: "zh-CN", Domain: "https://example.com",
	}}, LookupOptions{FallbackAny: true})
	if err != nil || hit.Hits != 1 || hit.Sources[0] != SourceCacheTemplate || *hit.Translations[0] != "在 7.1s 内同步了 44 条记录" {
		t.Fatalf("expected pack template hit, got %+v err=%v", hit, err)
	}

	// Wrong domain must NOT leak via FallbackAny.
	wrongDom, err := st.LookupBatch(context.Background(), []LookupItem{{
		Source: "Synced 44 records in 7.1s", SourceLang: "en", TargetLang: "zh-CN", Domain: "https://other.example",
	}}, LookupOptions{FallbackAny: true})
	if err != nil || wrongDom.Hits != 0 || wrongDom.Sources[0] != "miss" {
		t.Fatalf("expected miss for wrong pack domain, got %+v err=%v", wrongDom, err)
	}

	// Deleting the pack cleans up its templates.
	if err := st.DeletePack("h2-pack"); err != nil {
		t.Fatal(err)
	}
	afterDel, err := st.LookupBatch(context.Background(), []LookupItem{{
		Source: "Synced 44 records in 7.1s", SourceLang: "en", TargetLang: "zh-CN", Domain: "https://example.com",
	}}, LookupOptions{FallbackAny: true})
	if err != nil || afterDel.Hits != 0 || afterDel.Sources[0] != "miss" {
		t.Fatalf("expected miss after deleting pack, got %+v err=%v", afterDel, err)
	}
}

func BenchmarkH2TemplateLookup10k(b *testing.B) {
	st, err := Open(filepath.Join(b.TempDir(), "bench.sqlite3"), h2StrictValidator)
	if err != nil {
		b.Fatal(err)
	}
	defer st.Close()

	cloudScope := "cloud:ch_bench:model-a:policy1"
	entries := make([]ModelCacheEntry, 0, 10000)
	for i := 0; i < 10000; i++ {
		entries = append(entries, ModelCacheEntry{
			Source:      fmt.Sprintf("Worker %d processed %d items in %d.5s for job group %d", i, i%97, (i%30)+1, i%500),
			Translation: fmt.Sprintf("工作线程 %d 在 %d.5s 内为任务组 %d 处理了 %d 项", i, (i%30)+1, i%500, i%97),
			SourceLang:  "en",
			TargetLang:  "zh-CN",
			Channel:     "cloud",
			Scope:       cloudScope,
		})
	}
	// Seed a target template that differs in numeric values from the queried sentence.
	entries[5000] = ModelCacheEntry{
		Source:      "Ran 23 tests in 4.7s",
		Translation: "在 4.7s 内运行了 23 个测试",
		SourceLang:  "en",
		TargetLang:  "zh-CN",
		Channel:     "cloud",
		Scope:       cloudScope,
	}
	if err := st.EnqueueModelCache(entries); err != nil {
		b.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		b.Fatal(err)
	}

	ctx := context.Background()
	item := []LookupItem{{
		Source:     "Ran 12 tests in 1.2s",
		SourceLang: "en",
		TargetLang: "zh-CN",
		Domain:     "*",
	}}
	opts := LookupOptions{
		Scopes:       []string{cloudScope},
		FallbackAny:  true,
		MinCacheTier: CacheTierCloud,
	}

	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := st.LookupBatch(ctx, item, opts)
		if err != nil {
			b.Fatal(err)
		}
		if res.Hits != 1 || res.Sources[0] != SourceCacheTemplate {
			b.Fatalf("unexpected bench result: %+v", res)
		}
	}
}
