package store

import (
	"fmt"
	"path/filepath"
	"testing"
)

func TestRegressionV0210PruneBatchesDeterministic(t *testing.T) {
	const (
		sameTS = int64(1700000000000)
		extra  = 5
		total  = MaxGlossaryBatches + extra
	)

	makeOrder := func(asc bool) []int {
		order := make([]int, total)
		for i := 0; i < total; i++ {
			if asc {
				order[i] = i
			} else {
				order[i] = total - 1 - i
			}
		}
		return order
	}

	cases := []struct {
		name  string
		order []int
	}{
		{name: "InsertDescHighIDFirst", order: makeOrder(false)},
		{name: "InsertAscLowIDFirst", order: makeOrder(true)},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st, err := Open(filepath.Join(t.TempDir(), "prune_batches.sqlite3"), testValidator)
			if err != nil {
				t.Fatal(err)
			}
			defer st.Close()

			tx, err := st.db.Begin()
			if err != nil {
				t.Fatal(err)
			}
			for _, idx := range tc.order {
				batchID := fmt.Sprintf("gb_%03d", idx)
				if _, err := tx.Exec(
					`INSERT INTO glossary_batches(id, operation_id, target_lang, rejected_count, status, created_at)
					 VALUES(?, '', 'zh-CN', 1, 'done', ?)`,
					batchID, sameTS,
				); err != nil {
					_ = tx.Rollback()
					t.Fatalf("insert batch %s failed: %v", batchID, err)
				}
				if _, err := tx.Exec(
					`INSERT INTO glossary_changes(batch_id, entry_id, en_norm, target_lang, action, before_json, after_json, created_at)
					 VALUES(?, ?, ?, 'zh-CN', 'reject', '{}', '{}', ?)`,
					batchID, int64(idx+1), fmt.Sprintf("term%03d", idx), sameTS,
				); err != nil {
					_ = tx.Rollback()
					t.Fatalf("insert change for %s failed: %v", batchID, err)
				}
			}

			if err := pruneGlossaryRejectedAndBatchesTx(tx); err != nil {
				_ = tx.Rollback()
				t.Fatalf("pruneGlossaryRejectedAndBatchesTx failed: %v", err)
			}
			if err := tx.Commit(); err != nil {
				t.Fatal(err)
			}

			rows, err := st.db.Query(`SELECT id FROM glossary_batches ORDER BY id ASC`)
			if err != nil {
				t.Fatal(err)
			}
			defer rows.Close()
			var remainingBatches []string
			for rows.Next() {
				var id string
				if err := rows.Scan(&id); err != nil {
					t.Fatal(err)
				}
				remainingBatches = append(remainingBatches, id)
			}
			if err := rows.Err(); err != nil {
				t.Fatal(err)
			}
			if len(remainingBatches) != MaxGlossaryBatches {
				t.Fatalf("remaining glossary_batches = %d, want %d", len(remainingBatches), MaxGlossaryBatches)
			}

			remainingSet := make(map[string]bool, len(remainingBatches))
			for _, id := range remainingBatches {
				remainingSet[id] = true
			}
			for i := 0; i < extra; i++ {
				wantDeleted := fmt.Sprintf("gb_%03d", i)
				if remainingSet[wantDeleted] {
					t.Errorf("expected smallest batch %s to be deleted, but it still exists", wantDeleted)
				}
			}
			for i := extra; i < total; i++ {
				wantKept := fmt.Sprintf("gb_%03d", i)
				if !remainingSet[wantKept] {
					t.Errorf("expected larger batch %s to be kept, but it was deleted", wantKept)
				}
			}

			var changeCount int
			if err := st.db.QueryRow(`SELECT COUNT(*) FROM glossary_changes`).Scan(&changeCount); err != nil {
				t.Fatal(err)
			}
			if changeCount != MaxGlossaryBatches {
				t.Fatalf("remaining glossary_changes = %d, want %d", changeCount, MaxGlossaryBatches)
			}

			for i := 0; i < extra; i++ {
				wantDeleted := fmt.Sprintf("gb_%03d", i)
				var cnt int
				if err := st.db.QueryRow(`SELECT COUNT(*) FROM glossary_changes WHERE batch_id = ?`, wantDeleted).Scan(&cnt); err != nil {
					t.Fatal(err)
				}
				if cnt != 0 {
					t.Errorf("expected glossary_changes for deleted batch %s to be purged, got %d", wantDeleted, cnt)
				}
			}
		})
	}
}
