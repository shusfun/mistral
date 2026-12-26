package store

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

func openGlossaryCountStore(tb testing.TB) *Store {
	tb.Helper()
	st, err := Open(filepath.Join(tb.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() { _ = st.Close() })
	return st
}

func seedGlossaryCountRows(tb testing.TB, st *Store, pending, active int) {
	tb.Helper()
	for i := 0; i < pending; i++ {
		src := []string{"auto", "seed"}[i%2]
		if _, err := st.UpsertGlossaryEntry(GlossaryUpsert{
			EN: fmt.Sprintf("pendingterm%d", i), TargetLang: []string{"zh-CN", "ja"}[i%2],
			Translation: "待确认", Source: src, Status: "pending", Confidence: 0.6,
		}); err != nil {
			tb.Fatal(err)
		}
	}
	for i := 0; i < active; i++ {
		if _, err := st.UpsertGlossaryEntry(GlossaryUpsert{
			EN: fmt.Sprintf("activeterm%d", i), TargetLang: "zh-CN",
			Translation: "生效", Source: "manual", Status: "active",
		}); err != nil {
			tb.Fatal(err)
		}
	}
}

func TestGlossaryCountPendingAcrossLanguages(t *testing.T) {
	st := openGlossaryCountStore(t)
	base, err := st.CountGlossaryPending()
	if err != nil {
		t.Fatal(err)
	}
	seedGlossaryCountRows(t, st, 7, 5)
	got, err := st.CountGlossaryPending()
	if err != nil {
		t.Fatal(err)
	}
	if got-base != 7 {
		t.Fatalf("CountGlossaryPending = %d (base %d), want +7", got, base)
	}
	// 驳回一条后计数同步减一（计数只读 status，不靠内存缓存，不会漂移）。
	entries, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Source: "pending"})
	if err != nil || len(entries) == 0 {
		t.Fatalf("list pending: %v %d", err, len(entries))
	}
	if _, err := st.RejectGlossaryEntry(entries[0].ID); err != nil {
		t.Fatal(err)
	}
	after, _ := st.CountGlossaryPending()
	if after != got-1 {
		t.Fatalf("after reject = %d, want %d", after, got-1)
	}
}

// 计数必须走覆盖索引：status 被 /api/v1/status 高频轮询，回表或全表扫描都不允许。
func TestGlossaryCountPendingUsesCoveringIndex(t *testing.T) {
	st := openGlossaryCountStore(t)
	rows, err := st.readDB.Query("EXPLAIN QUERY PLAN " + glossaryPendingCountSQL)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	joined := strings.Join(plan, " | ")
	if !strings.Contains(joined, "COVERING INDEX idx_glossary_source") {
		t.Fatalf("pending count must use covering index idx_glossary_source, plan: %s", joined)
	}
	if strings.Contains(joined, "SCAN glossary_entries") && !strings.Contains(joined, "USING COVERING INDEX") {
		t.Fatalf("pending count scans the table: %s", joined)
	}
}

func BenchmarkGlossaryCountPending(b *testing.B) {
	st := openGlossaryCountStore(b)
	seedGlossaryCountRows(b, st, 400, 1500)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := st.CountGlossaryPending(); err != nil {
			b.Fatal(err)
		}
	}
}
