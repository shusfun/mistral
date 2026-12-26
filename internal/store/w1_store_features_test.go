package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"path/filepath"
	"sync"
	"testing"
)

func TestW1_KeyHashExactByteEquality(t *testing.T) {
	cases := []struct {
		src    string
		srcL   string
		tgtL   string
		domain string
	}{
		{"hello world", "en", "zh-CN", "*"},
		{"  hello\r\nworld\t", "en-US", "zh_Hant_TW", "https://example.com"},
		{"<script>&\"quotes\"\\slash</script>", "en", "zh-CN", "example.com"},
		{"ctrl:\x00\x01\x08\x0b\x0c\x1f!", "en", "zh-CN", ""},
		{"unicode sep \u2028 and \u2029 end", "auto", "zh-CN", "*"},
		{"invalid utf8 \xff\xfe bytes", "en", "zh-CN", "*"},
		{"中文与 Emoji 🚀 混合测试", "zh-CN", "en", "https://site.dev/a?b=1&c=2"},
		{"", "en", "zh-CN", "*"},
	}
	// Verify every single ASCII byte 0x00..0x7f matches encoding/json.Marshal.
	for b := 0; b < 128; b++ {
		cases = append(cases, struct {
			src    string
			srcL   string
			tgtL   string
			domain string
		}{"x" + string(rune(b)) + "y", "en", "zh-CN", "*"})
	}

	hashJSON := func(parts ...string) []byte {
		b, err := json.Marshal(parts)
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(b)
		return sum[:]
	}

	for i, tc := range cases {
		gotDict := DictKey(tc.src, tc.srcL, tc.tgtL, tc.domain)
		wantDict := hashJSON(NormalizeSource(tc.src), NormalizeLang(tc.srcL), NormalizeLang(tc.tgtL), tc.domain, "")
		if !bytes.Equal(gotDict, wantDict) {
			t.Fatalf("case %d DictKey mismatch: got %x want %x", i, gotDict, wantDict)
		}
		gotBase := ModelBaseKey(tc.src, tc.srcL, tc.tgtL)
		wantBase := hashJSON(NormalizeSource(tc.src), NormalizeLang(tc.srcL), NormalizeLang(tc.tgtL))
		if !bytes.Equal(gotBase, wantBase) {
			t.Fatalf("case %d ModelBaseKey mismatch: got %x want %x", i, gotBase, wantBase)
		}
		if loose := NormalizeLooseSource(tc.src); loose != "" {
			gotNorm := ModelNormKey(tc.src, tc.srcL, tc.tgtL)
			wantNorm := hashJSON(loose, NormalizeLang(tc.srcL), NormalizeLang(tc.tgtL))
			if !bytes.Equal(gotNorm, wantNorm) {
				t.Fatalf("case %d ModelNormKey mismatch: got %x want %x", i, gotNorm, wantNorm)
			}
		}
		if tc.src != "" {
			gotTpl := ModelTemplateKey(tc.src, tc.srcL, tc.tgtL)
			wantTpl := hashJSON(tc.src, NormalizeLang(tc.srcL), NormalizeLang(tc.tgtL))
			if !bytes.Equal(gotTpl, wantTpl) {
				t.Fatalf("case %d ModelTemplateKey mismatch: got %x want %x", i, gotTpl, wantTpl)
			}
		}
	}
}

func TestW1_ApplyActiveAuditBatchModelSnapshotAndUndo(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "audit_active.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	add := func(en, trans, source, status string, conf float64) GlossaryEntry {
		t.Helper()
		e, err := st.UpsertGlossaryEntry(GlossaryUpsert{
			EN:          en,
			TargetLang:  "zh-CN",
			Translation: trans,
			Source:      source,
			Status:      status,
			Confidence:  conf,
		})
		if err != nil {
			t.Fatal(err)
		}
		return e
	}

	autoUpd := add("backpressure", "反压", "auto", "active", 0.80)
	autoKO := add("gRPC", "通用远程过程调用", "auto", "active", 0.78)
	autoRej := add("something", "某事", "auto", "active", 0.76)
	manualActive := add("sharding", "手动分片", "manual", "active", 1.0)
	seedActive := add("corridor", "种子走廊", "seed", "active", 0.9)
	autoPending := add("latch", "门闩", "auto", "pending", 0.6)

	res, err := st.ApplyActiveAuditBatch(ActiveAuditBatchInput{
		OperationID: "op_audit_1",
		TargetLang:  "zh-CN",
		Update: []ActiveAuditUpdateItem{
			{ID: autoUpd.ID, Translation: "背压", Confidence: 0.95},
			{ID: autoUpd.ID, Translation: "重复忽略", Confidence: 0.99},
			{ID: autoKO.ID, KeepOriginal: true, Translation: "应清空", Confidence: 0.96},
			{ID: manualActive.ID, Translation: "试图覆盖手动", Confidence: 0.99},
			{ID: seedActive.ID, Translation: "试图覆盖种子", Confidence: 0.99},
			{ID: autoPending.ID, Translation: "试图覆盖待确认", Confidence: 0.99},
		},
		RejectIDs: []int64{
			autoUpd.ID, // already updated, must be skipped
			autoRej.ID,
			manualActive.ID,
			seedActive.ID,
			autoPending.ID,
		},
		CallsUsed:    2,
		Day:          "2026-12-25",
		ChannelID:    "ch_abc",
		ChannelLabel: "OpenAI Main",
		Model:        "gpt-4o",
	})
	if err != nil {
		t.Fatalf("ApplyActiveAuditBatch failed: %v", err)
	}
	if res.BatchID == "" || res.UpdatedCount != 2 || res.RejectedCount != 1 {
		t.Fatalf("expected updated=2 rejected=1, got %+v", res)
	}

	// Verify model snapshot stored and returned by ListGlossaryBatches.
	batches, err := st.ListGlossaryBatches(10)
	if err != nil {
		t.Fatal(err)
	}
	var found *GlossaryBatch
	for i := range batches {
		if batches[i].ID == res.BatchID {
			found = &batches[i]
			break
		}
	}
	if found == nil || found.Reason != "audit_active" || found.UpdatedCount != 2 || found.RejectedCount != 1 ||
		found.CallsUsed != 2 || found.ChannelID != "ch_abc" || found.ChannelLabel != "OpenAI Main" || found.Model != "gpt-4o" {
		t.Fatalf("unexpected audit batch metadata: %+v", found)
	}

	// Verify protected rows are untouched.
	checkEntry := func(id int64, wantStatus, wantTrans string, wantKO bool) {
		t.Helper()
		var got GlossaryEntry
		var keepInt int
		var ex, inc string
		err := st.readDB.QueryRow(`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ?`, id).
			Scan(&got.ID, &got.EN, &got.ENNorm, &got.TargetLang, &got.Translation, &keepInt,
				&got.Source, &got.Status, &got.Confidence, &ex, &inc, &got.CreatedAt, &got.UpdatedAt)
		if err != nil {
			t.Fatalf("query id=%d failed: %v", id, err)
		}
		got.KeepOriginal = keepInt != 0
		if got.Status != wantStatus || got.Translation != wantTrans || got.KeepOriginal != wantKO {
			t.Fatalf("id=%d mismatch: got status=%s trans=%q ko=%v; want status=%s trans=%q ko=%v",
				id, got.Status, got.Translation, got.KeepOriginal, wantStatus, wantTrans, wantKO)
		}
	}
	checkEntry(autoUpd.ID, "active", "背压", false)
	checkEntry(autoKO.ID, "active", "", true)
	checkEntry(autoRej.ID, "rejected", "某事", false)
	checkEntry(manualActive.ID, "active", "手动分片", false)
	checkEntry(seedActive.ID, "active", "种子走廊", false)
	checkEntry(autoPending.ID, "pending", "门闩", false)

	// Simulate prune deleting rejected row, then undo batch -> all 3 restored to active.
	if _, err := st.db.Exec(`DELETE FROM glossary_entries WHERE id = ?`, autoRej.ID); err != nil {
		t.Fatal(err)
	}
	reverted, err := st.UndoGlossaryBatch(res.BatchID)
	if err != nil {
		t.Fatalf("UndoGlossaryBatch failed: %v", err)
	}
	if reverted != 3 {
		t.Fatalf("expected reverted=3, got %d", reverted)
	}
	checkEntry(autoUpd.ID, "active", "反压", false)
	checkEntry(autoKO.ID, "active", "通用远程过程调用", false)
	checkEntry(autoRej.ID, "active", "某事", false)

	// Zero changes but CallsUsed > 0 still writes a batch record with model snapshot.
	emptyRes, err := st.ApplyActiveAuditBatch(ActiveAuditBatchInput{
		OperationID:  "op_audit_empty",
		TargetLang:   "zh-CN",
		CallsUsed:    1,
		Day:          "2026-12-25",
		ChannelID:    "ch_xyz",
		ChannelLabel: "Claude",
		Model:        "claude-sonnet-4",
	})
	if err != nil || emptyRes.BatchID == "" || emptyRes.UpdatedCount != 0 || emptyRes.RejectedCount != 0 {
		t.Fatalf("expected recorded empty audit batch, got %+v err=%v", emptyRes, err)
	}
	// RecordGlossaryBatchMetaWithModel stores snapshot properly.
	metaID, err := st.RecordGlossaryBatchMetaWithModel("op_meta", "zh-CN", "done", "ok", 1, 123, "2026-12-25", "ch_m", "MetaChan", "m-1")
	if err != nil || metaID == "" {
		t.Fatalf("RecordGlossaryBatchMetaWithModel failed: id=%q err=%v", metaID, err)
	}
	batches2, err := st.ListGlossaryBatches(10)
	if err != nil {
		t.Fatal(err)
	}
	var foundEmpty, foundMeta bool
	for _, b := range batches2 {
		if b.ID == emptyRes.BatchID && b.Reason == "audit_active" && b.Model == "claude-sonnet-4" && b.CallsUsed == 1 {
			foundEmpty = true
		}
		if b.ID == metaID && b.ChannelID == "ch_m" && b.ChannelLabel == "MetaChan" && b.Model == "m-1" {
			foundMeta = true
		}
	}
	if !foundEmpty || !foundMeta {
		t.Fatalf("missing snapshot batches: foundEmpty=%v foundMeta=%v batches=%+v", foundEmpty, foundMeta, batches2)
	}
}

func TestW1_UndoRejectOfManualEntrySameMs(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "undo_manual_same_ms.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	manual, err := st.UpsertGlossaryEntry(GlossaryUpsert{
		EN:          "tenant",
		TargetLang:  "zh-CN",
		Translation: "租户",
		Source:      "manual",
		Status:      "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.RejectGlossaryEntry(manual.ID); err != nil {
		t.Fatal(err)
	}
	batches, err := st.ListGlossaryBatches(5)
	if err != nil || len(batches) == 0 {
		t.Fatalf("expected reject batch, got %+v err=%v", batches, err)
	}
	reverted, err := st.UndoGlossaryBatch(batches[0].ID)
	if err != nil || reverted != 1 {
		t.Fatalf("expected immediate undo of rejected manual entry to revert 1, got %d err=%v", reverted, err)
	}
	list, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Query: "tenant"})
	if err != nil || len(list) != 1 || list[0].Status != "active" || list[0].Source != "manual" {
		t.Fatalf("expected manual entry restored active, got %+v err=%v", list, err)
	}
}

func TestW1_UsageIdleZeroWritesAndMemoryAggregation(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "usage_idle.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	before := st.WriteCount()
	for i := 0; i < 50; i++ {
		if err := st.RecordUsage(UsageAttempt{
			Channel:          "cloud",
			ModelKey:         "gpt-4o",
			PromptTokens:     10,
			CompletionTokens: 5,
			Chars:            20,
		}); err != nil {
			t.Fatal(err)
		}
	}
	// RecordUsage must NOT synchronously write to SQLite.
	if got := st.WriteCount(); got != before {
		t.Fatalf("RecordUsage performed synchronous DB writes: before=%d after=%d", before, got)
	}
	sum, err := st.UsageSummary()
	if err != nil {
		t.Fatal(err)
	}
	if sum.TotalCloudRequests != 50 || sum.TotalPromptTokens != 500 || sum.TotalCompletionTokens != 250 {
		t.Fatalf("unexpected aggregated UsageSummary: %+v", sum)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	afterFlush := st.WriteCount()
	if afterFlush != before+1 {
		t.Fatalf("expected exactly 1 batched DB write on Flush, before=%d after=%d", before, afterFlush)
	}
	// Subsequent idle Flush must perform 0 writes.
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	if got := st.WriteCount(); got != afterFlush {
		t.Fatalf("expected 0 DB writes on idle Flush, before=%d after=%d", afterFlush, got)
	}
}

func TestW1_SingleflightAndModelBytesTracking(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "sf_bytes.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	sc := "cloud:ch_sf:gpt-4o:p1"
	entries := make([]ModelCacheEntry, 10)
	for i := range entries {
		entries[i] = ModelCacheEntry{
			Source:      fmt.Sprintf("sf source %d", i),
			Translation: fmt.Sprintf("并发译文 %d", i),
			SourceLang:  "en",
			TargetLang:  "zh-CN",
			Channel:     "cloud",
			Scope:       sc,
		}
	}
	if err := st.EnqueueModelCache(entries); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	var dbBytes int64
	if err := st.readDB.QueryRow(`SELECT COALESCE(SUM(bytes), 0) FROM model_blocks`).Scan(&dbBytes); err != nil {
		t.Fatal(err)
	}
	if got := st.modelBytes.Load(); got != dbBytes || got <= 0 {
		t.Fatalf("modelBytes mismatch after flush: atomic=%d db=%d", got, dbBytes)
	}

	var bid string
	if err := st.readDB.QueryRow(`SELECT block_id FROM model_blocks LIMIT 1`).Scan(&bid); err != nil {
		t.Fatal(err)
	}
	st.decoded.Clear()

	var wg sync.WaitGroup
	start := make(chan struct{})
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func(slot int) {
			defer wg.Done()
			<-start
			rec, ok := st.readBlockRecord(bid, slot%len(entries))
			if !ok || rec.Translation == "" {
				t.Errorf("concurrent readBlockRecord failed for slot %d", slot)
			}
		}(g)
	}
	close(start)
	wg.Wait()

	// Verify modelBytes drops back to 0 after clearing scope.
	if _, _, err := st.ClearCache(ClearCacheOpts{Scope: sc}); err != nil {
		t.Fatal(err)
	}
	if got := st.modelBytes.Load(); got != 0 {
		t.Fatalf("expected modelBytes=0 after ClearCache(scope), got %d", got)
	}
}

func TestW1_MemoryDBOpenClose(t *testing.T) {
	st, err := Open(":memory:", testValidator)
	if err != nil {
		t.Fatal(err)
	}
	if st.readDB != st.db {
		t.Fatalf("expected memory DB to share readDB and db")
	}
	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source: "mem test", Translation: "内存测试", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:c:m:p",
	}}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	res, err := st.LookupBatch(context.Background(), []LookupItem{{
		Source: "mem test", SourceLang: "en", TargetLang: "zh-CN", Domain: "*",
	}}, LookupOptions{Scopes: []string{"cloud:c:m:p"}})
	if err != nil || res.Hits != 1 {
		t.Fatalf("memory DB lookup failed: res=%+v err=%v", res, err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
}
