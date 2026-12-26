package store

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRegressionV029_FallbackAnyGlossarySuffixIsolation(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	base1 := "cloud:ch_a:gpt-4o:policy1"
	base2 := "cloud:ch_b:claude-3:policy1"
	suf1 := "-g111111111111"
	suf2 := "-g222222222222"

	// Exact + norm + template entries under base1 (no glossary), base1+suf1, base1+suf2.
	if err := st.EnqueueModelCache([]ModelCacheEntry{
		{Source: "Run contract check", Translation: "旧无术语译文", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base1},
		{Source: "Run contract check", Translation: "术语版本一译文", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base1 + suf1},
		{Source: "Ran 10 contract checks in 2.0s", Translation: "无术语在 2.0s 内运行了 10 次契约检查", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base1},
		{Source: "Ran 10 contract checks in 2.0s", Translation: "术语一在 2.0s 内运行了 10 次契约检查", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base1 + suf1},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	// Also seed pending-only norm & template entries under base1 (no glossary) and base1+suf1.
	if err := st.EnqueueModelCache([]ModelCacheEntry{
		{Source: "Pending lane item", Translation: "待刷盘无术语", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base1},
		{Source: "Pending lane item", Translation: "待刷盘术语一", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base1 + suf1},
		{Source: "Synced 5 pending lanes in 1.5s", Translation: "待刷无术语在 1.5s 同步 5 条", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base1},
		{Source: "Synced 5 pending lanes in 1.5s", Translation: "待刷术语一在 1.5s 同步 5 条", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base1 + suf1},
	}); err != nil {
		t.Fatal(err)
	}

	lookup := func(src string, scopes []string) (string, string) {
		t.Helper()
		res, err := st.LookupBatch(context.Background(), []LookupItem{{
			Source: src, SourceLang: "en", TargetLang: "zh-CN", Domain: "*",
		}}, LookupOptions{
			Scopes:       scopes,
			FallbackAny:  true,
			MinCacheTier: CacheTierCloud,
		})
		if err != nil {
			t.Fatal(err)
		}
		if res.Translations[0] == nil {
			return "", res.Sources[0]
		}
		return *res.Translations[0], res.Sources[0]
	}

	// 1. Requesting suf2 must NOT fall back to no-suffix or suf1 (exact SQLite).
	if tr, src := lookup("Run contract check", []string{base2 + suf2}); tr != "" {
		t.Errorf("exact fallback leaked across glossary suffix for suf2: got %q (%s)", tr, src)
	}
	// 2. Requesting suf1 SHOULD cross-channel reuse base1+suf1 (exact SQLite).
	if tr, src := lookup("Run contract check", []string{base2 + suf1}); tr != "术语版本一译文" || src != "cache_fallback" {
		t.Errorf("exact fallback should reuse matching suf1 across channels: got %q (%s)", tr, src)
	}
	// 3. Requesting NO suffix must NOT hit suf1 even if suf1 is newer (SQLite exact).
	// Write a fresh suf1-only item.
	if err := st.EnqueueModelCache([]ModelCacheEntry{
		{Source: "Only glossary cached sentence", Translation: "仅术语缓存", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base1 + suf1},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	if tr, src := lookup("Only glossary cached sentence", []string{base2}); tr != "" {
		t.Errorf("exact fallback without suffix leaked glossary-tagged entry: got %q (%s)", tr, src)
	}
	// 4. Normalized SQLite fallback: suf2 must miss.
	if tr, src := lookup("  Run   contract check ", []string{base2 + suf2}); tr != "" {
		t.Errorf("norm sqlite fallback leaked across glossary suffix for suf2: got %q (%s)", tr, src)
	}
	// 5. Normalized SQLite fallback: suf1 must hit base1+suf1.
	if tr, src := lookup("  Run   contract check ", []string{base2 + suf1}); tr != "术语版本一译文" {
		t.Errorf("norm sqlite fallback should reuse matching suf1: got %q (%s)", tr, src)
	}
	// 6. Template SQLite fallback: suf2 must miss, suf1 must hit suf1.
	if tr, src := lookup("Ran 22 contract checks in 3.5s", []string{base2 + suf2}); tr != "" {
		t.Errorf("template sqlite fallback leaked across glossary suffix for suf2: got %q (%s)", tr, src)
	}
	if tr, src := lookup("Ran 22 contract checks in 3.5s", []string{base2 + suf1}); tr != "术语一在 3.5s 内运行了 22 次契约检查" {
		t.Errorf("template sqlite fallback should reuse matching suf1: got %q (%s)", tr, src)
	}
	// 7. Pending norm fallback: suf2 must miss, suf1 must hit suf1.
	if tr, src := lookup("  Pending   lane item ", []string{base2 + suf2}); tr != "" {
		t.Errorf("pending norm fallback leaked across glossary suffix for suf2: got %q (%s)", tr, src)
	}
	if tr, src := lookup("  Pending   lane item ", []string{base2 + suf1}); tr != "待刷盘术语一" {
		t.Errorf("pending norm fallback should reuse matching suf1: got %q (%s)", tr, src)
	}
	// 8. Pending template fallback: suf2 must miss, suf1 must hit suf1.
	if tr, src := lookup("Synced 9 pending lanes in 4.2s", []string{base2 + suf2}); tr != "" {
		t.Errorf("pending template fallback leaked across glossary suffix for suf2: got %q (%s)", tr, src)
	}
	if tr, src := lookup("Synced 9 pending lanes in 4.2s", []string{base2 + suf1}); tr != "待刷术语一在 4.2s 同步 9 条" {
		t.Errorf("pending template fallback should reuse matching suf1: got %q (%s)", tr, src)
	}
	// 9. Unflushed glossary-only entry must not leak into no-suffix pending norm/tpl fallback.
	if err := st.EnqueueModelCache([]ModelCacheEntry{
		{Source: "Pending glossary only", Translation: "待刷仅术语", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base1 + suf1},
		{Source: "Loaded 3 glossary rows in 1.1s", Translation: "加载 3 行耗时 1.1s", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base1 + suf1},
	}); err != nil {
		t.Fatal(err)
	}
	if tr, src := lookup("  Pending   glossary only ", []string{base2}); tr != "" {
		t.Errorf("pending norm fallback without suffix leaked glossary entry: got %q (%s)", tr, src)
	}
	if tr, src := lookup("Loaded 8 glossary rows in 2.2s", []string{base2}); tr != "" {
		t.Errorf("pending template fallback without suffix leaked glossary entry: got %q (%s)", tr, src)
	}
}

func TestRegressionV029_OverwriteOrphanBlockCleanup(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	scope := "cloud:ch_orphan:gpt-4o:policy1"
	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source:      "Single entry sentence",
		Translation: "旧译文内容",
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

	var oldBlockID string
	if err := st.db.QueryRow(`SELECT block_id FROM model_cache WHERE scope = ?`, scope).Scan(&oldBlockID); err != nil {
		t.Fatal(err)
	}

	// Overwrite the same (base_k, scope) with a new translation -> new block_id.
	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source:      "Single entry sentence",
		Translation: "全新覆盖译文内容",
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

	var modelBlockCnt, blockCnt int
	_ = st.db.QueryRow(`SELECT COUNT(*) FROM model_blocks WHERE block_id = ?`, oldBlockID).Scan(&modelBlockCnt)
	_ = st.db.QueryRow(`SELECT COUNT(*) FROM blocks WHERE id = ?`, oldBlockID).Scan(&blockCnt)
	if modelBlockCnt != 0 || blockCnt != 0 {
		t.Fatalf("overwritten orphan block %s leaked: model_blocks=%d blocks=%d", oldBlockID, modelBlockCnt, blockCnt)
	}
}

func TestRegressionV029_CacheStatsGlossaryMergeAndClearRouteModel(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	base := "cloud:ch_stat:gpt-4o:policy1"
	for i := 0; i < 300; i++ {
		st.recordScopeStat(fmt.Sprintf("%s-g%012x", base, i), true)
	}
	st.mu.Lock()
	statKeys := len(st.cacheStats)
	st.mu.Unlock()
	if statKeys != 1 {
		t.Errorf("expected 300 glossary variants to merge into 1 scopeStat key, got %d", statKeys)
	}

	// ClearCache with both RouteID and Model must clear all -g and -tv variants of that route+model only.
	if err := st.EnqueueModelCache([]ModelCacheEntry{
		{Source: "s1", Translation: "t1", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_1:gpt-4o:p1"},
		{Source: "s2", Translation: "t2", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_1:gpt-4o:p1-g0123456789ab"},
		{Source: "s3", Translation: "t3", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_1:gpt-4o:p1-tv2-gabcdef012345"},
		{Source: "s4", Translation: "t4", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_1:gpt-4o-mini:p1"},
		{Source: "s5", Translation: "t5", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_2:gpt-4o:p1"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	cleared, vac, err := st.ClearCache(ClearCacheOpts{RouteID: "ch_1", Model: "gpt-4o"})
	if err != nil {
		t.Fatalf("ClearCache(RouteID+Model) failed: %v", err)
	}
	if vac || cleared != 3 {
		t.Fatalf("expected cleared=3 vacuumed=false, got cleared=%d vac=%v", cleared, vac)
	}
	var remaining int
	_ = st.db.QueryRow(`SELECT COUNT(*) FROM model_cache`).Scan(&remaining)
	if remaining != 2 {
		t.Fatalf("expected 2 unrelated rows remaining, got %d", remaining)
	}
}

func TestRegressionV029_RecordGlossaryBatchMetaUpdatesLastRunAt(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	before := time.Now().UnixMilli()
	if _, err := st.RecordGlossaryBatchMeta("op-skip", "zh-CN", "skipped", "no_new_samples", 0, "2026-12-24", 0); err != nil {
		t.Fatal(err)
	}
	state, err := st.GetGlossaryCurateState()
	if err != nil {
		t.Fatal(err)
	}
	if state.LastRunAt < before {
		t.Fatalf("expected LastRunAt >= %d after skipped batch with callsUsed=0 && cursorMS=0, got %d", before, state.LastRunAt)
	}
	if state.LastCacheCreatedAt != 0 {
		t.Fatalf("expected LastCacheCreatedAt to remain 0 when cursorMS=0, got %d", state.LastCacheCreatedAt)
	}
}

func TestRegressionV029_UpsertGlossaryEntryTermConflict(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	_, err = st.UpsertGlossaryEntry(GlossaryUpsert{
		EN: "alpha-term", TargetLang: "zh-CN", Translation: "甲术语", Source: "manual", Status: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	e2, err := st.UpsertGlossaryEntry(GlossaryUpsert{
		EN: "beta-term", TargetLang: "zh-CN", Translation: "乙术语", Source: "manual", Status: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.UpsertGlossaryEntry(GlossaryUpsert{
		ID: e2.ID, EN: "Alpha-Term", TargetLang: "zh-CN", Translation: "冲突改名", Source: "manual", Status: "active",
	})
	if err == nil || err.Error() != "glossary_term_exists" {
		t.Fatalf("expected glossary_term_exists error on rename conflict, got %v", err)
	}
}

func TestRegressionV029_InferScriptLangAndPurgeErrorsAndStats(t *testing.T) {
	for _, word := range []string{"Café", "résumé", "naïve"} {
		if got := InferScriptLang(word); got != "en" {
			t.Errorf("InferScriptLang(%q) = %q, want %q", word, got, "en")
		}
	}

	// PurgeBadCloudCache must clear stale scopeStats when scope becomes empty.
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	sc := "cloud:ch_purge:gpt-4o:p1"
	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source: "Bad entry", Translation: "BAD_REPLY", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: sc,
	}}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	st.recordScopeStat(sc, true)
	deleted, ran, err := st.PurgeBadCloudCache("v029-stats", func(_, tr, _ string) bool {
		return tr == "BAD_REPLY"
	})
	if err != nil || !ran || deleted != 1 {
		t.Fatalf("purge failed: deleted=%d ran=%v err=%v", deleted, ran, err)
	}
	st.mu.Lock()
	_, leftover := st.cacheStats[sc]
	st.mu.Unlock()
	if leftover {
		t.Errorf("PurgeBadCloudCache left stale scopeStats entry for emptied scope %q", sc)
	}

	// PurgeBadCloudCache must return error rather than persisting marker when a page scan fails with !advanced.
	st2, err := Open(filepath.Join(t.TempDir(), "purge_fail.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st2.Close()

	if err := st2.EnqueueModelCache([]ModelCacheEntry{{
		Source: "Corrupt slot row", Translation: "ok", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: sc,
	}}); err != nil {
		t.Fatal(err)
	}
	if err := st2.Flush(); err != nil {
		t.Fatal(err)
	}
	if _, err := st2.db.Exec(`UPDATE model_cache SET slot = 'not-an-int'`); err != nil {
		t.Fatal(err)
	}
	if _, ran, err := st2.PurgeBadCloudCache("v029-scan-fail", func(_, _, _ string) bool { return false }); err == nil || ran {
		t.Errorf("expected error and ran=false when page scan makes no progress, got ran=%v err=%v", ran, err)
	}
	if cur, ok, err := st2.GetMeta(badCloudCachePurgeMetaKey); err != nil || (ok && cur == "v029-scan-fail") {
		t.Errorf("marker must not be persisted on failed scan: ok=%v cur=%q err=%v", ok, cur, err)
	}
	if !strings.Contains(badCloudCachePurgeMetaKey, "purge") {
		t.Errorf("unexpected meta key: %s", badCloudCachePurgeMetaKey)
	}
}
