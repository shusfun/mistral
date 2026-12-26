package store

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"testing"
	"time"
)

func TestV029_BaseScopeWithoutGlossaryAndCacheStatsMerge(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"cloud:ch_1:gpt-4o:policy1", "cloud:ch_1:gpt-4o:policy1"},
		{"cloud:ch_1:gpt-4o:policy1-g0123456789ab", "cloud:ch_1:gpt-4o:policy1"},
		{"cloud:ch_1:gpt-4o:policy1-gABCDEF012345", "cloud:ch_1:gpt-4o:policy1-gABCDEF012345"}, // uppercase not matched
		{"cloud:ch_1:gpt-4o:policy1-g01234", "cloud:ch_1:gpt-4o:policy1-g01234"},               // too short
		{"cloud:ch_1:deepl-gabcdef012345", "cloud:ch_1:deepl"},
		{"", ""},
	}
	for _, tc := range cases {
		if got := BaseScopeWithoutGlossary(tc.in); got != tc.want {
			t.Errorf("BaseScopeWithoutGlossary(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	rid, mod := ParseScopeRouteAndModel("cloud:ch_1:gpt-4o:policy1-g0123456789ab")
	if rid != "ch_1" || mod != "gpt-4o" {
		t.Fatalf("ParseScopeRouteAndModel with suffix = (%q, %q), want (ch_1, gpt-4o)", rid, mod)
	}
	rid2, mod2 := ParseScopeRouteAndModel("cloud:ch_1:deepl-g0123456789ab")
	if rid2 != "ch_1" || mod2 != "deepl" {
		t.Fatalf("ParseScopeRouteAndModel deepl with suffix = (%q, %q), want (ch_1, deepl)", rid2, mod2)
	}

	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	base := "cloud:ch_merge:gpt-4o:p1"
	if err := st.EnqueueModelCache([]ModelCacheEntry{
		{Source: "one", Translation: "一", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base},
		{Source: "two", Translation: "二", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base + "-g111111111111"},
		{Source: "three", Translation: "三", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base + "-g222222222222"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	// Record hits/misses on different -g variants.
	st.recordScopeStat(base+"-g111111111111", true)
	st.recordScopeStat(base+"-g222222222222", true)
	st.recordScopeStat(base+"-g333333333333", false)

	stats, err := st.CacheStats()
	if err != nil {
		t.Fatal(err)
	}
	if len(stats.Scopes) != 1 {
		t.Fatalf("expected 1 merged base scope in CacheStats, got %+v", stats.Scopes)
	}
	got := stats.Scopes[0]
	if got.Scope != base || got.Entries != 3 || got.Hits != 2 || got.Misses != 1 || got.Bytes <= 0 {
		t.Fatalf("unexpected merged CacheScopeStat: %+v", got)
	}
}

func TestV029_ClearCacheByRouteModelAndSharedBlockIntegrity(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// Validation errors.
	if _, err := st.ClearCacheByRouteModel(context.Background(), "", "gpt-4o"); err == nil {
		t.Fatal("expected error for empty routeID")
	}
	if _, err := st.ClearCacheByRouteModel(context.Background(), "ch_1", ""); err == nil {
		t.Fatal("expected error for empty model")
	}
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := st.ClearCacheByRouteModel(canceledCtx, "ch_1", "gpt-4o"); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}

	// Flush target entries + unrelated entry into separate blocks.
	if err := st.EnqueueModelCache([]ModelCacheEntry{
		{Source: "Shared A", Translation: "共享A", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_1:gpt-4o:p1"},
		{Source: "Shared B", Translation: "共享B", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_1:gpt-4o:p1-g111111111111"},
		{Source: "Synced 10 jobs in 2s", Translation: "在 2s 同步 10 个任务", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_1:gpt-4o:p1-tv2-g222222222222"},
		{Source: "Keep other route", Translation: "保留其他路由", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_2:gpt-4o:p1"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	// Overwriting only "Shared A" must keep the block alive because "Shared B" and others still reference it.
	var sharedBlockID string
	if err := st.db.QueryRow(`SELECT block_id FROM model_cache WHERE scope = 'cloud:ch_1:gpt-4o:p1'`).Scan(&sharedBlockID); err != nil {
		t.Fatal(err)
	}
	if err := st.EnqueueModelCache([]ModelCacheEntry{
		{Source: "Shared A", Translation: "共享A-新版", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_1:gpt-4o:p1"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	var aliveCnt int
	_ = st.db.QueryRow(`SELECT COUNT(*) FROM model_blocks WHERE block_id = ?`, sharedBlockID).Scan(&aliveCnt)
	if aliveCnt != 1 {
		t.Fatalf("shared block %s was prematurely deleted while still referenced", sharedBlockID)
	}

	// ClearCacheByRouteModel clears all ch_1/gpt-4o scopes (including norm & templates) and leaves ch_2 intact.
	cleared, err := st.ClearCacheByRouteModel(context.Background(), "ch_1", "gpt-4o")
	if err != nil {
		t.Fatalf("ClearCacheByRouteModel failed: %v", err)
	}
	if cleared != 3 {
		t.Fatalf("expected 3 rows cleared, got %d", cleared)
	}
	for _, tbl := range []string{"model_cache", "model_cache_norm", "cache_templates"} {
		var n int
		_ = st.db.QueryRow(`SELECT COUNT(*) FROM ` + tbl + ` WHERE scope LIKE 'cloud:ch_1:gpt-4o:%'`).Scan(&n)
		if n != 0 {
			t.Errorf("table %s still has %d rows for cleared route+model", tbl, n)
		}
	}
	var orphanBlocks int
	_ = st.db.QueryRow(`SELECT COUNT(*) FROM model_blocks mb WHERE NOT EXISTS (SELECT 1 FROM model_cache WHERE block_id = mb.block_id) AND NOT EXISTS (SELECT 1 FROM model_cache_norm WHERE block_id = mb.block_id) AND NOT EXISTS (SELECT 1 FROM cache_templates WHERE block_id = mb.block_id)`).Scan(&orphanBlocks)
	if orphanBlocks != 0 {
		t.Fatalf("expected 0 orphan model_blocks after ClearCacheByRouteModel, got %d", orphanBlocks)
	}
}

func TestV029_ReadNewCacheSamplesPageSameMsCloudOnlyAndCursor(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// Fallback cursor when store_meta key is unset uses glossary_curate_state.last_cache_created_at.
	if _, err := st.RecordGlossaryBatchMeta("op-init", "zh-CN", "done", "", 1, "2026-12-24", 100); err != nil {
		t.Fatal(err)
	}
	fbCur, err := st.GetGlossaryCursor()
	if err != nil {
		t.Fatal(err)
	}
	if fbCur.CreatedAt != 100 || len(fbCur.BaseK) != 0 || fbCur.Scope != "" {
		t.Fatalf("unexpected fallback cursor: %+v", fbCur)
	}

	// Recording a skipped batch with callsUsed=0, cursorMS=0, day="" must preserve daily_day, daily_calls, last_cache_created_at, total_runs.
	beforeSkip := time.Now().UnixMilli()
	if _, err := st.RecordGlossaryBatchMeta("op-skip-empty-day", "zh-CN", "skipped", "cooldown", 0, "", 0); err != nil {
		t.Fatal(err)
	}
	state, err := st.GetGlossaryCurateState()
	if err != nil {
		t.Fatal(err)
	}
	if state.LastCacheCreatedAt != 100 || state.DailyDay != "2026-12-24" || state.DailyCalls != 1 || state.TotalRuns != 1 || state.LastRunAt < beforeSkip {
		t.Fatalf("skipped meta batch clobbered curate state: %+v", state)
	}

	// Insert 605 cloud entries + 20 local entries all at the exact same millisecond (> 100).
	entries := make([]ModelCacheEntry, 0, 625)
	for i := 0; i < 605; i++ {
		entries = append(entries, ModelCacheEntry{
			Source:      fmt.Sprintf("Cloud sample %04d", i),
			Translation: fmt.Sprintf("云端样本 %04d", i),
			SourceLang:  "en",
			TargetLang:  "zh-CN",
			Channel:     "cloud",
			Scope:       "cloud:ch_cur:gpt-4o:p1",
		})
	}
	for i := 0; i < 20; i++ {
		entries = append(entries, ModelCacheEntry{
			Source:      fmt.Sprintf("Local sample %04d", i),
			Translation: fmt.Sprintf("本地样本 %04d", i),
			SourceLang:  "en",
			TargetLang:  "zh-CN",
			Channel:     "local",
			Scope:       "local:v1:hash:m",
		})
	}
	if err := st.EnqueueModelCache(entries); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	const sameTS int64 = 1766590005000
	if _, err := st.db.Exec(`UPDATE model_cache SET created_at = ?`, sameTS); err != nil {
		t.Fatal(err)
	}

	writesBefore := st.WriteCount()
	seen := make(map[string]int)
	cur := fbCur
	pages := 0
	for {
		samples, nextCur, err := st.ReadNewCacheSamplesPage(context.Background(), cur, "zh-CN", 200, true)
		if err != nil {
			t.Fatal(err)
		}
		if len(samples) == 0 {
			break
		}
		pages++
		for _, sm := range samples {
			seen[sm.Source]++
		}
		if compareCacheSampleCursor(nextCur, cur) <= 0 {
			t.Fatalf("cursor did not strictly advance: prev=%+v next=%+v", cur, nextCur)
		}
		cur = nextCur
	}
	if st.WriteCount() != writesBefore {
		t.Fatalf("ReadNewCacheSamplesPage must perform zero DB writes: before=%d after=%d", writesBefore, st.WriteCount())
	}
	if len(seen) != 605 || pages != 4 {
		t.Fatalf("expected 605 unique cloud samples across 4 pages with zero skips/locals, got unique=%d pages=%d", len(seen), pages)
	}
	for src, cnt := range seen {
		if cnt != 1 {
			t.Fatalf("duplicate sample %q seen %d times", src, cnt)
		}
	}

	// SetGlossaryCursor / GetGlossaryCursor round-trip.
	if err := st.SetGlossaryCursor(cur); err != nil {
		t.Fatal(err)
	}
	gotCur, err := st.GetGlossaryCursor()
	if err != nil {
		t.Fatal(err)
	}
	if gotCur.CreatedAt != cur.CreatedAt || !bytes.Equal(gotCur.BaseK, cur.BaseK) || gotCur.Scope != cur.Scope {
		t.Fatalf("cursor round-trip mismatch: got=%+v want=%+v", gotCur, cur)
	}

	// ApplyCurateBatch with older CursorMS at same timestamp must NOT regress composite cursor.
	if _, err := st.ApplyCurateBatch(context.Background(), CurateBatchInput{
		OperationID: "op-no-regress",
		TargetLang:  "zh-CN",
		CursorMS:    sameTS,
		CallsUsed:   1,
		Day:         "2026-12-24",
	}); err != nil {
		t.Fatal(err)
	}
	afterCur, err := st.GetGlossaryCursor()
	if err != nil {
		t.Fatal(err)
	}
	if compareCacheSampleCursor(afterCur, cur) != 0 {
		t.Fatalf("ApplyCurateBatch regressed composite cursor: got=%+v want=%+v", afterCur, cur)
	}
}

func TestV029_ErrGlossaryTermExistsAndPendingIndexCleanupAndLimit5(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// ErrGlossaryTermExists via errors.Is.
	if _, err := st.UpsertGlossaryEntry(GlossaryUpsert{
		EN: "first-term", TargetLang: "zh-CN", Translation: "一", Source: "manual", Status: "active",
	}); err != nil {
		t.Fatal(err)
	}
	e2, err := st.UpsertGlossaryEntry(GlossaryUpsert{
		EN: "second-term", TargetLang: "zh-CN", Translation: "二", Source: "manual", Status: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpsertGlossaryEntry(GlossaryUpsert{
		ID: e2.ID, EN: "First-Term", TargetLang: "zh-CN", Translation: "冲突", Source: "manual", Status: "active",
	}); !errors.Is(err, ErrGlossaryTermExists) {
		t.Fatalf("expected ErrGlossaryTermExists, got %v", err)
	}

	// FallbackAny SQL LIMIT 5 must not hide an older matching glossary suffix behind 6 newer mismatched ones.
	base := "cloud:ch_lim:gpt-4o:p1"
	wantSuf := "-gaaaaaaaaaaaa"
	if err := st.EnqueueModelCache([]ModelCacheEntry{
		{Source: "Limit five test", Translation: "正确命中", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base + wantSuf},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 6; i++ {
		suf := fmt.Sprintf("-g%012x", i)
		if err := st.EnqueueModelCache([]ModelCacheEntry{
			{Source: "Limit five test", Translation: fmt.Sprintf("错误%d", i), SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base + suf},
		}); err != nil {
			t.Fatal(err)
		}
		if err := st.Flush(); err != nil {
			t.Fatal(err)
		}
	}
	res, err := st.LookupBatch(context.Background(), []LookupItem{
		{Source: "Limit five test", SourceLang: "en", TargetLang: "zh-CN", Domain: "*"},
	}, LookupOptions{Scopes: []string{"cloud:ch_other:claude-3:p1" + wantSuf}, FallbackAny: true, MinCacheTier: CacheTierCloud})
	if err != nil {
		t.Fatal(err)
	}
	if res.Translations[0] == nil || *res.Translations[0] != "正确命中" {
		t.Fatalf("expected matching suffix behind 6 newer mismatched rows to hit, got %+v", res)
	}

	// Secondary pending indexes must clean up empty buckets on Flush and ClearCache.
	if err := st.EnqueueModelCache([]ModelCacheEntry{
		{Source: "Synced 99 pending tasks in 1.2s", Translation: "在 1.2s 同步 99 个任务", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: base},
	}); err != nil {
		t.Fatal(err)
	}
	st.mu.Lock()
	nb := len(st.pendingNormByKey)
	tb := len(st.pendingTplByKey)
	st.mu.Unlock()
	if nb == 0 || tb == 0 {
		t.Fatalf("expected pending secondary indexes populated, got norm=%d tpl=%d", nb, tb)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	st.mu.Lock()
	nbAfter := len(st.pendingNormByKey)
	tbAfter := len(st.pendingTplByKey)
	st.mu.Unlock()
	if nbAfter != 0 || tbAfter != 0 {
		t.Fatalf("expected pending secondary indexes empty after Flush, got norm=%d tpl=%d", nbAfter, tbAfter)
	}
}
