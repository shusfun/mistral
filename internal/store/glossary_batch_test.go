package store

import (
	"path/filepath"
	"testing"
)

func seedPendingGlossary(t *testing.T, st *Store, terms ...string) []int64 {
	t.Helper()
	ids := make([]int64, 0, len(terms))
	for _, en := range terms {
		e, err := st.UpsertGlossaryEntry(GlossaryUpsert{
			EN:          en,
			TargetLang:  "zh-CN",
			Translation: "译_" + en,
			Source:      "auto",
			Status:      "pending",
			Confidence:  0.8,
		})
		if err != nil {
			t.Fatalf("seedPendingGlossary(%s): %v", en, err)
		}
		ids = append(ids, e.ID)
	}
	return ids
}

func TestGlossaryBatchActionsAndRollback(t *testing.T) {
	t.Run("adopt_partial_missing_does_not_rollback", func(t *testing.T) {
		st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()
		ids := seedPendingGlossary(t, st, "alpha", "beta")
		done, failed, err := st.BatchGlossary([]int64{ids[0], 999999, ids[1]}, "adopt")
		if err != nil {
			t.Fatalf("BatchGlossary adopt error: %v", err)
		}
		if done != 2 {
			t.Fatalf("done = %d, want 2", done)
		}
		if len(failed) != 1 || failed[0].ID != 999999 || failed[0].Code != "glossary_entry_not_found" {
			t.Fatalf("failed = %+v, want [{999999 glossary_not_found}]", failed)
		}
		entries, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN"})
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if e.Status != "active" {
				t.Fatalf("entry %d (%s) status = %q, want active", e.ID, e.EN, e.Status)
			}
		}
	})

	t.Run("reject_records_batch_and_partial_missing", func(t *testing.T) {
		st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()
		ids := seedPendingGlossary(t, st, "gamma", "delta")
		done, failed, err := st.BatchGlossary([]int64{ids[0], 888888, ids[1]}, "reject")
		if err != nil {
			t.Fatalf("BatchGlossary reject error: %v", err)
		}
		if done != 2 || len(failed) != 1 || failed[0].ID != 888888 || failed[0].Code != "glossary_entry_not_found" {
			t.Fatalf("done=%d failed=%+v, want done=2 failed=[{888888 glossary_not_found}]", done, failed)
		}
		entries, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Source: "rejected"})
		if err != nil {
			t.Fatal(err)
		}
		if len(entries) != 2 {
			t.Fatalf("rejected count = %d, want 2", len(entries))
		}
	})

	t.Run("delete_partial_missing", func(t *testing.T) {
		st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()
		ids := seedPendingGlossary(t, st, "epsilon", "zeta")
		done, failed, err := st.BatchGlossary([]int64{ids[0], 777777}, "delete")
		if err != nil {
			t.Fatalf("BatchGlossary delete error: %v", err)
		}
		if done != 1 || len(failed) != 1 || failed[0].ID != 777777 || failed[0].Code != "glossary_entry_not_found" {
			t.Fatalf("done=%d failed=%+v, want done=1 failed=[{777777 glossary_not_found}]", done, failed)
		}
		entries, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN"})
		if err != nil {
			t.Fatal(err)
		}
		foundFirst, foundSecond := false, false
		for _, e := range entries {
			if e.ID == ids[0] {
				foundFirst = true
			}
			if e.ID == ids[1] {
				foundSecond = true
			}
		}
		if foundFirst || !foundSecond {
			t.Fatalf("after delete: foundFirst=%v (want false), foundSecond=%v (want true)", foundFirst, foundSecond)
		}
	})

	t.Run("all_failed_rolls_back_and_no_db_write", func(t *testing.T) {
		st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()
		beforeWrites := st.dbWrites.Load()
		done, failed, err := st.BatchGlossary([]int64{10001, 10002}, "adopt")
		if err != nil {
			t.Fatalf("BatchGlossary all failed error: %v", err)
		}
		if done != 0 || len(failed) != 2 {
			t.Fatalf("done=%d failed=%+v, want done=0 len(failed)=2", done, failed)
		}
		if got := st.dbWrites.Load(); got != beforeWrites {
			t.Fatalf("dbWrites changed on all-failed batch: %d -> %d", beforeWrites, got)
		}
	})
}
