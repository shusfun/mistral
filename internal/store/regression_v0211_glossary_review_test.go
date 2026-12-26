package store

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"
)

func TestRegressionV0211AutoModeSkipsLowConfidenceAndPromotesPending(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "auto_mode.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// Seed one existing pending term (should be promoted to active on high-conf auto decision)
	// and one existing manual active term (must never be overwritten).
	pendingEntry, err := st.UpsertGlossaryEntry(GlossaryUpsert{
		EN:          "telemetry",
		TargetLang:  "zh-CN",
		Translation: "旧译法遥测",
		Source:      "auto",
		Status:      "pending",
		Confidence:  0.6,
	})
	if err != nil {
		t.Fatal(err)
	}
	manualEntry, err := st.UpsertGlossaryEntry(GlossaryUpsert{
		EN:          "orchestrator",
		TargetLang:  "zh-CN",
		Translation: "手动编排器",
		Source:      "manual",
		Status:      "active",
		Confidence:  1.0,
	})
	if err != nil {
		t.Fatal(err)
	}

	res, err := st.ApplyCurateBatch(context.Background(), CurateBatchInput{
		OperationID:   "op_auto_mode",
		TargetLang:    "zh-CN",
		AutoAdoptMode: "auto",
		ConfidenceMin: 0.85,
		CallsUsed:     1,
		Day:           "2026-12-25",
		Items: []CurateItemDecision{
			{EN: "kubernetes", Translation: "K8s", Confidence: 0.95},
			{EN: "writing", Translation: "写作", Confidence: 0.60},
			{EN: "subject", Translation: "主题", Confidence: 0.84},
			{EN: "telemetry", Translation: "遥测", Confidence: 0.92},
			{EN: "orchestrator", Translation: "自动覆写", Confidence: 0.99},
		},
	})
	if err != nil {
		t.Fatalf("ApplyCurateBatch(auto) failed: %v", err)
	}
	if res.AddedCount != 1 || res.UpdatedCount != 1 || res.PendingCount != 0 {
		t.Fatalf("expected added=1 updated=1 pending=0, got %+v", res)
	}

	// Low-confidence words must NOT be written into pending at all.
	for _, word := range []string{"writing", "subject"} {
		entries, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Query: word})
		if err != nil {
			t.Fatal(err)
		}
		if len(entries) != 0 {
			t.Fatalf("auto mode must skip low-confidence word %q, got %+v", word, entries)
		}
	}

	// High-confidence new term is active immediately.
	k8s, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Query: "kubernetes"})
	if err != nil || len(k8s) != 1 || k8s[0].Status != "active" || k8s[0].Translation != "K8s" {
		t.Fatalf("expected kubernetes active/K8s, got err=%v entries=%+v", err, k8s)
	}

	// Existing pending term promoted to active with updated translation.
	tel, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Query: "telemetry"})
	if err != nil || len(tel) != 1 || tel[0].ID != pendingEntry.ID || tel[0].Status != "active" || tel[0].Translation != "遥测" {
		t.Fatalf("expected telemetry promoted to active/遥测, got err=%v entries=%+v", err, tel)
	}

	// Existing manual term must stay intact.
	man, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Query: "orchestrator"})
	if err != nil || len(man) != 1 || man[0].ID != manualEntry.ID || man[0].Translation != "手动编排器" {
		t.Fatalf("manual term must not be overwritten: err=%v entries=%+v", err, man)
	}

	// Default confMin when ConfidenceMin <= 0 in auto mode should be 0.75.
	resDef, err := st.ApplyCurateBatch(context.Background(), CurateBatchInput{
		OperationID:   "op_auto_def_conf",
		TargetLang:    "zh-CN",
		AutoAdoptMode: "auto",
		ConfidenceMin: 0,
		CallsUsed:     1,
		Day:           "2026-12-25",
		Items: []CurateItemDecision{
			{EN: "checkpoint", Translation: "检查点", Confidence: 0.75},
			{EN: "nothing", Translation: "什么也没有", Confidence: 0.74},
		},
	})
	if err != nil {
		t.Fatalf("ApplyCurateBatch(auto default conf) failed: %v", err)
	}
	if resDef.AddedCount != 1 || resDef.PendingCount != 0 {
		t.Fatalf("expected default confMin=0.75 to adopt checkpoint and skip nothing, got %+v", resDef)
	}

	// Existing high_confidence & all_pending semantics must remain intact.
	resHC, err := st.ApplyCurateBatch(context.Background(), CurateBatchInput{
		OperationID:   "op_hc",
		TargetLang:    "zh-CN",
		AutoAdoptMode: "high_confidence",
		ConfidenceMin: 0.85,
		CallsUsed:     1,
		Day:           "2026-12-25",
		Items: []CurateItemDecision{
			{EN: "shard", Translation: "分片", Confidence: 0.90},
			{EN: "backlog", Translation: "积压", Confidence: 0.60},
		},
	})
	if err != nil || resHC.AddedCount != 1 || resHC.PendingCount != 1 {
		t.Fatalf("high_confidence semantics broken: err=%v res=%+v", err, resHC)
	}
	resAP, err := st.ApplyCurateBatch(context.Background(), CurateBatchInput{
		OperationID:   "op_ap",
		TargetLang:    "zh-CN",
		AutoAdoptMode: "all_pending",
		ConfidenceMin: 0.85,
		CallsUsed:     1,
		Day:           "2026-12-25",
		Items: []CurateItemDecision{
			{EN: "canary", Translation: "金丝雀", Confidence: 0.99},
		},
	})
	if err != nil || resAP.AddedCount != 0 || resAP.PendingCount != 1 {
		t.Fatalf("all_pending semantics broken: err=%v res=%+v", err, resAP)
	}

	// Same-meaning pending entry should still be promoted in auto mode.
	samePending, err := st.UpsertGlossaryEntry(GlossaryUpsert{
		EN:          "rollback",
		TargetLang:  "zh-CN",
		Translation: "回滚",
		Source:      "auto",
		Status:      "pending",
		Confidence:  0.6,
	})
	if err != nil {
		t.Fatal(err)
	}
	resSame, err := st.ApplyCurateBatch(context.Background(), CurateBatchInput{
		OperationID:   "op_auto_same",
		TargetLang:    "zh-CN",
		AutoAdoptMode: "auto",
		ConfidenceMin: 0.85,
		CallsUsed:     1,
		Day:           "2026-12-25",
		Items: []CurateItemDecision{
			{EN: "rollback", Translation: "回滚", Confidence: 0.91},
		},
	})
	if err != nil {
		t.Fatalf("ApplyCurateBatch(auto same pending) failed: %v", err)
	}
	if resSame.UpdatedCount != 1 || resSame.PendingCount != 0 {
		t.Fatalf("expected same-meaning pending promoted, got %+v", resSame)
	}
	rb, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Query: "rollback"})
	if err != nil || len(rb) != 1 || rb[0].ID != samePending.ID || rb[0].Status != "active" {
		t.Fatalf("expected rollback active, got err=%v entries=%+v", err, rb)
	}

	// Undo restores promoted telemetry and removes newly added kubernetes.
	if _, err := st.UndoGlossaryBatch(res.BatchID); err != nil {
		t.Fatalf("UndoGlossaryBatch failed: %v", err)
	}
	k8sAfter, _, _ := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Query: "kubernetes"})
	telAfter, _, _ := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Query: "telemetry"})
	if len(k8sAfter) != 0 || len(telAfter) != 1 || telAfter[0].Status != "pending" || telAfter[0].Translation != "旧译法遥测" {
		t.Fatalf("undo did not restore auto batch: k8s=%+v tel=%+v", k8sAfter, telAfter)
	}
}

func TestRegressionV0211ApplyPendingReviewBatchAndUndo(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "pending_review.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	addPending := func(en, trans string, conf float64) GlossaryEntry {
		t.Helper()
		e, err := st.UpsertGlossaryEntry(GlossaryUpsert{
			EN:          en,
			TargetLang:  "zh-CN",
			Translation: trans,
			Source:      "auto",
			Status:      "pending",
			Confidence:  conf,
		})
		if err != nil {
			t.Fatal(err)
		}
		return e
	}

	adoptUpdate := addPending("debounce", "去抖动", 0.60)
	adoptKeepOrig := addPending("WebAssembly", "网页汇编", 0.65)
	adoptKeepTrans := addPending("throttle", "节流", 0.70)
	reject1 := addPending("writing", "写作", 0.50)
	reject2 := addPending("subject", "主题", 0.50)

	manualPending, err := st.UpsertGlossaryEntry(GlossaryUpsert{
		EN:          "manualterm",
		TargetLang:  "zh-CN",
		Translation: "手动待确认",
		Source:      "manual",
		Status:      "pending",
		Confidence:  1.0,
	})
	if err != nil {
		t.Fatal(err)
	}
	alreadyActive, err := st.UpsertGlossaryEntry(GlossaryUpsert{
		EN:          "activeword",
		TargetLang:  "zh-CN",
		Translation: "已生效",
		Source:      "auto",
		Status:      "active",
		Confidence:  0.95,
	})
	if err != nil {
		t.Fatal(err)
	}

	res, err := st.ApplyPendingReviewBatch(context.Background(), PendingReviewBatchInput{
		OperationID: "op_review_1",
		TargetLang:  "zh-CN",
		Adopt: []PendingReviewAdoptItem{
			{ID: adoptUpdate.ID, Translation: "防抖", Confidence: 0.93},
			{ID: adoptUpdate.ID, Translation: "重复忽略", Confidence: 0.99}, // duplicate must be ignored
			{ID: adoptKeepOrig.ID, KeepOriginal: true, Translation: "不应保留", Confidence: 0.95},
			{ID: adoptKeepTrans.ID, Translation: "   ", Confidence: 0.88}, // empty keeps existing translation
			{ID: manualPending.ID, Translation: "覆写失败", Confidence: 0.99},
			{ID: alreadyActive.ID, Translation: "覆写失败", Confidence: 0.99},
		},
		RejectIDs: []int64{
			adoptUpdate.ID, // already adopted -> must be skipped
			reject1.ID,
			reject1.ID, // duplicate
			reject2.ID,
			manualPending.ID,
			alreadyActive.ID,
		},
		CallsUsed: 2,
		Day:       "2026-12-25",
	})
	if err != nil {
		t.Fatalf("ApplyPendingReviewBatch failed: %v", err)
	}
	if res.BatchID == "" || res.AdoptedCount != 3 || res.RejectedCount != 2 {
		t.Fatalf("expected adopted=3 rejected=2 non-empty batchID, got %+v", res)
	}

	byID := func(id int64) (GlossaryEntry, bool) {
		entries, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Source: "all"})
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if e.ID == id {
				return e, true
			}
		}
		rej, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Source: "rejected"})
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range rej {
			if e.ID == id {
				return e, true
			}
		}
		return GlossaryEntry{}, false
	}

	gotUpdate, ok := byID(adoptUpdate.ID)
	if !ok || gotUpdate.Status != "active" || gotUpdate.Translation != "防抖" || gotUpdate.KeepOriginal || gotUpdate.Confidence != 0.93 {
		t.Fatalf("adoptUpdate mismatch: %+v", gotUpdate)
	}
	gotKO, ok := byID(adoptKeepOrig.ID)
	if !ok || gotKO.Status != "active" || !gotKO.KeepOriginal || gotKO.Translation != "" || gotKO.Confidence != 0.95 {
		t.Fatalf("adoptKeepOrig mismatch: %+v", gotKO)
	}
	gotKT, ok := byID(adoptKeepTrans.ID)
	if !ok || gotKT.Status != "active" || gotKT.Translation != "节流" || gotKT.Confidence != 0.88 {
		t.Fatalf("adoptKeepTrans mismatch: %+v", gotKT)
	}
	gotR1, ok := byID(reject1.ID)
	if !ok || gotR1.Status != "rejected" {
		t.Fatalf("reject1 mismatch: %+v", gotR1)
	}
	gotR2, ok := byID(reject2.ID)
	if !ok || gotR2.Status != "rejected" {
		t.Fatalf("reject2 mismatch: %+v", gotR2)
	}
	gotMan, ok := byID(manualPending.ID)
	if !ok || gotMan.Status != "pending" || gotMan.Translation != "手动待确认" {
		t.Fatalf("manualPending must be untouched: %+v", gotMan)
	}
	gotAct, ok := byID(alreadyActive.ID)
	if !ok || gotAct.Status != "active" || gotAct.Translation != "已生效" {
		t.Fatalf("alreadyActive must be untouched: %+v", gotAct)
	}

	// Verify curate state updated.
	cState, err := st.GetGlossaryCurateState()
	if err != nil {
		t.Fatal(err)
	}
	if cState.DailyDay != "2026-12-25" || cState.DailyCalls != 2 || cState.TotalRuns != 1 || cState.LastRunAt <= 0 {
		t.Fatalf("curate state not updated properly: %+v", cState)
	}

	// Verify batch metadata.
	batches, err := st.ListGlossaryBatches(10)
	if err != nil {
		t.Fatal(err)
	}
	var found bool
	for _, b := range batches {
		if b.ID == res.BatchID {
			found = true
			if b.AddedCount != 3 || b.RejectedCount != 2 || b.CallsUsed != 2 || b.Status != "done" {
				t.Fatalf("batch metadata mismatch: %+v", b)
			}
		}
	}
	if !found {
		t.Fatalf("batch %s not found in %+v", res.BatchID, batches)
	}

	// Undo batch must restore ALL adopted & rejected entries back to pending with original fields.
	reverted, err := st.UndoGlossaryBatch(res.BatchID)
	if err != nil {
		t.Fatalf("UndoGlossaryBatch failed: %v", err)
	}
	if reverted != 5 {
		t.Fatalf("expected reverted=5, got %d", reverted)
	}
	for _, orig := range []GlossaryEntry{adoptUpdate, adoptKeepOrig, adoptKeepTrans, reject1, reject2} {
		got, ok := byID(orig.ID)
		if !ok || got.Status != "pending" || got.Translation != orig.Translation || got.KeepOriginal != orig.KeepOriginal {
			t.Fatalf("entry %s not restored properly: got=%+v want=%+v", orig.EN, got, orig)
		}
	}
}

func TestRegressionV0211ApplyPendingReviewUndoAfterPrune(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "pending_review_prune.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// Pre-fill MaxGlossaryRejected rejected rows so subsequent rejects trigger pruning.
	tx, err := st.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < MaxGlossaryRejected; i++ {
		term := fmt.Sprintf("oldrej%04d", i)
		if _, err := tx.Exec(
			`INSERT INTO glossary_entries(en, en_norm, target_lang, translation, keep_original, source, status, confidence, examples_json, inconsistent_json, created_at, updated_at)
			 VALUES(?, ?, 'zh-CN', '旧驳回', 0, 'auto', 'rejected', 0.5, '[]', '[]', ?, ?)`,
			term, term, int64(1000+i), int64(1000+i),
		); err != nil {
			_ = tx.Rollback()
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}

	var adoptIDs []int64
	var rejectIDs []int64
	for i := 0; i < 3; i++ {
		e, err := st.UpsertGlossaryEntry(GlossaryUpsert{
			EN: fmt.Sprintf("keepterm%d", i), TargetLang: "zh-CN", Translation: "保留词", Source: "auto", Status: "pending", Confidence: 0.6,
		})
		if err != nil {
			t.Fatal(err)
		}
		adoptIDs = append(adoptIDs, e.ID)
	}
	for i := 0; i < 5; i++ {
		e, err := st.UpsertGlossaryEntry(GlossaryUpsert{
			EN: fmt.Sprintf("junkword%d", i), TargetLang: "zh-CN", Translation: "杂词", Source: "auto", Status: "pending", Confidence: 0.5,
		})
		if err != nil {
			t.Fatal(err)
		}
		rejectIDs = append(rejectIDs, e.ID)
	}

	adopts := make([]PendingReviewAdoptItem, 0, len(adoptIDs))
	for _, id := range adoptIDs {
		adopts = append(adopts, PendingReviewAdoptItem{ID: id, Translation: "专业译名", Confidence: 0.92})
	}
	res, err := st.ApplyPendingReviewBatch(context.Background(), PendingReviewBatchInput{
		OperationID: "op_review_prune",
		TargetLang:  "zh-CN",
		Adopt:       adopts,
		RejectIDs:   rejectIDs,
		CallsUsed:   1,
		Day:         "2026-12-25",
	})
	if err != nil {
		t.Fatalf("ApplyPendingReviewBatch failed: %v", err)
	}
	if res.AdoptedCount != 3 || res.RejectedCount != 5 {
		t.Fatalf("unexpected result: %+v", res)
	}

	// Simulate the rejected rows having been pruned from glossary_entries after the batch.
	if _, err := st.db.Exec(`DELETE FROM glossary_entries WHERE status = 'rejected' AND en_norm LIKE 'junkword%'`); err != nil {
		t.Fatal(err)
	}

	reverted, err := st.UndoGlossaryBatch(res.BatchID)
	if err != nil {
		t.Fatalf("UndoGlossaryBatch after prune failed: %v", err)
	}
	if reverted != 8 {
		t.Fatalf("expected reverted=8 after prune, got %d", reverted)
	}
	pendingList, counts, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Source: "pending"})
	if err != nil {
		t.Fatal(err)
	}
	if len(pendingList) != 8 || counts.Pending != 8 {
		t.Fatalf("expected all 8 entries restored to pending, got len=%d counts=%+v", len(pendingList), counts)
	}
}
