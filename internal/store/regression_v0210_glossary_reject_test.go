package store

import (
	"fmt"
	"path/filepath"
	"testing"
)

func TestRegressionV0210RejectAllPendingGlossary(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// Seeded migration already includes 4 manual active zh-CN entries.
	activeBefore, countsBefore, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Source: "manual"})
	if err != nil {
		t.Fatal(err)
	}
	if len(activeBefore) == 0 || countsBefore.Active == 0 {
		t.Fatalf("expected seeded manual active entries, got len=%d counts=%+v", len(activeBefore), countsBefore)
	}

	// Add zh-CN pending, zh-CN manual active, and ja pending entries.
	for i := 0; i < 3; i++ {
		if _, err := st.UpsertGlossaryEntry(GlossaryUpsert{
			EN:          fmt.Sprintf("zhpending%d", i),
			TargetLang:  "zh-CN",
			Translation: fmt.Sprintf("待确认%d", i),
			Source:      "auto",
			Status:      "pending",
			Confidence:  0.6,
		}); err != nil {
			t.Fatal(err)
		}
	}
	manualZH, err := st.UpsertGlossaryEntry(GlossaryUpsert{
		EN:          "zhmanualkeep",
		TargetLang:  "zh-CN",
		Translation: "保留手动词",
		Source:      "manual",
		Status:      "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	jaPending, err := st.UpsertGlossaryEntry(GlossaryUpsert{
		EN:          "japendingterm",
		TargetLang:  "ja",
		Translation: "保留候補",
		Source:      "auto",
		Status:      "pending",
		Confidence:  0.7,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Scenario 1: RejectAllPendingGlossary("zh-CN") rejects only zh-CN pending.
	rejected, batchID, err := st.RejectAllPendingGlossary("zh-CN")
	if err != nil {
		t.Fatalf("RejectAllPendingGlossary failed: %v", err)
	}
	if rejected != 3 {
		t.Fatalf("rejected = %d, want 3", rejected)
	}
	if batchID == "" {
		t.Fatalf("expected non-empty batchID")
	}

	zhPendingAfter, zhCountsAfter, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Source: "pending"})
	if err != nil {
		t.Fatal(err)
	}
	if len(zhPendingAfter) != 0 || zhCountsAfter.Pending != 0 {
		t.Fatalf("expected 0 zh-CN pending after reject all, got len=%d counts=%+v", len(zhPendingAfter), zhCountsAfter)
	}

	zhManualAfter, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Query: manualZH.EN})
	if err != nil || len(zhManualAfter) != 1 || zhManualAfter[0].Status != "active" {
		t.Fatalf("manual active zh-CN entry affected: err=%v entries=%+v", err, zhManualAfter)
	}
	zhActiveAfter, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Source: "active"})
	if err != nil || len(zhActiveAfter) != countsBefore.Active+1 {
		t.Fatalf("active zh-CN entries count changed unexpectedly: err=%v got=%d want=%d", err, len(zhActiveAfter), countsBefore.Active+1)
	}

	jaPendingAfter, jaCountsAfter, err := st.ListGlossary(GlossaryFilter{TargetLang: "ja", Source: "pending"})
	if err != nil || len(jaPendingAfter) != 1 || jaPendingAfter[0].ID != jaPending.ID || jaCountsAfter.Pending != 1 {
		t.Fatalf("ja pending entry must not be affected: err=%v entries=%+v counts=%+v", err, jaPendingAfter, jaCountsAfter)
	}

	batches, err := st.ListGlossaryBatches(10)
	if err != nil {
		t.Fatal(err)
	}
	foundBatch := false
	for _, b := range batches {
		if b.ID == batchID && b.RejectedCount == 3 && b.Status == "done" && b.TargetLang == "zh-CN" {
			foundBatch = true
			break
		}
	}
	if !foundBatch {
		t.Fatalf("expected batch %s with rejected_count=3 status=done target_lang=zh-CN, got %+v", batchID, batches)
	}

	// Scenario 3: Calling again when 0 pending returns 0, "", nil without creating an empty batch.
	writesBefore := st.dbWrites.Load()
	batchCountBefore := len(batches)
	rejZero, bidZero, err := st.RejectAllPendingGlossary("zh-CN")
	if err != nil {
		t.Fatalf("empty RejectAllPendingGlossary failed: %v", err)
	}
	if rejZero != 0 || bidZero != "" {
		t.Fatalf("expected (0, \"\", nil), got (%d, %q, %v)", rejZero, bidZero, err)
	}
	if st.dbWrites.Load() != writesBefore {
		t.Fatalf("expected no dbWrites increment on 0 pending: before=%d after=%d", writesBefore, st.dbWrites.Load())
	}
	batchesAfterEmpty, err := st.ListGlossaryBatches(10)
	if err != nil {
		t.Fatal(err)
	}
	if len(batchesAfterEmpty) != batchCountBefore {
		t.Fatalf("empty RejectAllPendingGlossary created a batch: before=%d after=%d", batchCountBefore, len(batchesAfterEmpty))
	}

	// Undo batch 1 and confirm all 3 zh-CN pending entries are restored.
	reverted, err := st.UndoGlossaryBatch(batchID)
	if err != nil {
		t.Fatalf("UndoGlossaryBatch(%s) failed: %v", batchID, err)
	}
	if reverted != 3 {
		t.Fatalf("reverted = %d, want 3", reverted)
	}
	zhPendingRestored, zhCountsRestored, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Source: "pending"})
	if err != nil || len(zhPendingRestored) != 3 || zhCountsRestored.Pending != 3 {
		t.Fatalf("expected 3 zh-CN pending restored, got len=%d counts=%+v err=%v", len(zhPendingRestored), zhCountsRestored, err)
	}
}

func TestRegressionV0210RejectAllPendingUndo205AndPrune(t *testing.T) {
	// Subcase A: 205 pending entries rejected in one batch then undone -> all 205 restored as pending.
	t.Run("Undo205", func(t *testing.T) {
		st, err := Open(filepath.Join(t.TempDir(), "undo205.sqlite3"), testValidator)
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		const total = 205
		for i := 0; i < total; i++ {
			if _, err := st.UpsertGlossaryEntry(GlossaryUpsert{
				EN:          fmt.Sprintf("batchterm%04d", i),
				TargetLang:  "zh-CN",
				Translation: fmt.Sprintf("批量术语%04d", i),
				Source:      "auto",
				Status:      "pending",
				Confidence:  0.65,
			}); err != nil {
				t.Fatalf("insert %d failed: %v", i, err)
			}
		}

		rejected, batchID, err := st.RejectAllPendingGlossary("zh-CN")
		if err != nil {
			t.Fatalf("RejectAllPendingGlossary failed: %v", err)
		}
		if rejected != total || batchID == "" {
			t.Fatalf("got (%d, %q), want (%d, non-empty)", rejected, batchID, total)
		}
		_, countsMid, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Source: "pending"})
		if err != nil || countsMid.Pending != 0 {
			t.Fatalf("expected 0 pending after reject all, got counts=%+v err=%v", countsMid, err)
		}

		reverted, err := st.UndoGlossaryBatch(batchID)
		if err != nil {
			t.Fatalf("UndoGlossaryBatch failed: %v", err)
		}
		if reverted != total {
			t.Fatalf("reverted = %d, want %d", reverted, total)
		}
		pendingAfter, countsAfter, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Source: "pending"})
		if err != nil || len(pendingAfter) != total || countsAfter.Pending != total {
			t.Fatalf("expected %d pending restored, got len=%d counts=%+v err=%v", total, len(pendingAfter), countsAfter, err)
		}
	})

	// Subcase B: exceeding MaxGlossaryRejected so rejected rows from the batch are genuinely pruned,
	// then UndoGlossaryBatch still rebuilds and restores all of them from before_json.
	t.Run("UndoAfterPruneOverMaxRejected", func(t *testing.T) {
		st, err := Open(filepath.Join(t.TempDir(), "prune.sqlite3"), testValidator)
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		// Migration seeds 4 active manual rows, so up to MaxGlossaryEntries-4 pending rows can be added via Upsert.
		activeExisting, err := st.CountGlossaryActiveOrPending()
		if err != nil {
			t.Fatal(err)
		}
		batchTotal := MaxGlossaryEntries - activeExisting
		if batchTotal <= 0 {
			t.Fatalf("unexpected activeExisting=%d", activeExisting)
		}

		tx, err := st.db.Begin()
		if err != nil {
			t.Fatal(err)
		}
		for i := 0; i < batchTotal; i++ {
			en := fmt.Sprintf("pruneterm%04d", i)
			if _, err := tx.Exec(
				`INSERT INTO glossary_entries(en, en_norm, target_lang, translation, keep_original, source, status, confidence, examples_json, inconsistent_json, created_at, updated_at)
				 VALUES(?, ?, 'zh-CN', ?, 0, 'auto', 'pending', 0.6, '[]', '[]', 1000, 1000)`,
				en, en, fmt.Sprintf("裁剪术语%04d", i),
			); err != nil {
				_ = tx.Rollback()
				t.Fatalf("seed %d failed: %v", i, err)
			}
		}
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}

		rejected, batchID, err := st.RejectAllPendingGlossary("zh-CN")
		if err != nil {
			t.Fatalf("RejectAllPendingGlossary failed: %v", err)
		}
		if int(rejected) != batchTotal || batchID == "" {
			t.Fatalf("got (%d, %q), want (%d, non-empty)", rejected, batchID, batchTotal)
		}

		// Add & reject 10 more entries (total rejected = batchTotal + 10 > MaxGlossaryRejected),
		// forcing pruneGlossaryRejectedAndBatchesTx to drop oldest rows belonging to batchID.
		extra := activeExisting + 10
		for i := 0; i < extra; i++ {
			e, err := st.UpsertGlossaryEntry(GlossaryUpsert{
				EN:          fmt.Sprintf("newerreject%02d", i),
				TargetLang:  "zh-CN",
				Translation: fmt.Sprintf("新驳回%02d", i),
				Source:      "auto",
				Status:      "pending",
				Confidence:  0.6,
			})
			if err != nil {
				t.Fatalf("upsert extra %d failed: %v", i, err)
			}
			if _, err := st.RejectGlossaryEntry(e.ID); err != nil {
				t.Fatalf("reject extra %d failed: %v", i, err)
			}
		}

		var prunedCnt int
		if err := st.db.QueryRow(`SELECT COUNT(*) FROM glossary_entries WHERE en_norm LIKE 'pruneterm%'`).Scan(&prunedCnt); err != nil {
			t.Fatal(err)
		}
		if prunedCnt >= batchTotal {
			t.Fatalf("expected some pruneterm rows to be pruned below %d, still have %d", batchTotal, prunedCnt)
		}

		reverted, err := st.UndoGlossaryBatch(batchID)
		if err != nil {
			t.Fatalf("UndoGlossaryBatch after prune failed: %v", err)
		}
		if reverted != batchTotal {
			t.Fatalf("reverted = %d, want %d", reverted, batchTotal)
		}
		var restoredCnt int
		if err := st.db.QueryRow(`SELECT COUNT(*) FROM glossary_entries WHERE en_norm LIKE 'pruneterm%' AND status = 'pending'`).Scan(&restoredCnt); err != nil {
			t.Fatal(err)
		}
		if restoredCnt != batchTotal {
			t.Fatalf("restored pending pruneterm count = %d, want %d", restoredCnt, batchTotal)
		}
	})
}
