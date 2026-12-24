package store

import (
	"context"
	"fmt"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestW1Repro_ReadSlotDataRace(t *testing.T) {
	recs := make([]BlockRecord, 16)
	for i := range recs {
		recs[i] = BlockRecord{
			Source:      fmt.Sprintf("source line %d", i),
			Translation: fmt.Sprintf("译文行 %d", i),
			SourceLang:  "en",
			TargetLang:  "zh-CN",
		}
	}
	raw, err := encodeBlockLines(recs)
	if err != nil {
		t.Fatal(err)
	}
	blk := parseDecodedBlock(raw)

	const goroutines = 16
	start := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(goroutines)
	for g := 0; g < goroutines; g++ {
		go func() {
			defer wg.Done()
			<-start
			for slot := 0; slot < len(recs); slot++ {
				rec, ok := blk.readSlot(slot)
				if !ok || rec.Translation != fmt.Sprintf("译文行 %d", slot) {
					t.Errorf("slot %d mismatch: ok=%v rec=%+v", slot, ok, rec)
				}
			}
		}()
	}
	close(start)
	wg.Wait()
}

func TestW1Repro_UndoGlossaryBatchProtectsLaterManualEdit(t *testing.T) {
	t.Run("reject_then_manual_edit_same_id", func(t *testing.T) {
		st, err := Open(filepath.Join(t.TempDir(), "undo_manual.sqlite3"), testValidator)
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		entry, err := st.UpsertGlossaryEntry(GlossaryUpsert{
			EN:          "pipeline",
			TargetLang:  "zh-CN",
			Translation: "自动管线",
			Source:      "auto",
			Status:      "pending",
			Confidence:  0.6,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, batchID, err := st.RejectAllPendingGlossary("zh-CN")
		if err != nil || batchID == "" {
			t.Fatalf("RejectAllPendingGlossary failed: batchID=%q err=%v", batchID, err)
		}

		// Ensure updated_at > batch.created_at.
		time.Sleep(5 * time.Millisecond)

		_, err = st.UpsertGlossaryEntry(GlossaryUpsert{
			ID:          entry.ID,
			EN:          "pipeline",
			TargetLang:  "zh-CN",
			Translation: "手动流水线",
			Source:      "manual",
			Status:      "active",
			Confidence:  1.0,
		})
		if err != nil {
			t.Fatal(err)
		}

		reverted, err := st.UndoGlossaryBatch(batchID)
		if err != nil {
			t.Fatalf("UndoGlossaryBatch failed: %v", err)
		}
		if reverted != 0 {
			t.Fatalf("expected reverted=0 when entry was later edited manually, got %d", reverted)
		}
		list, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Query: "pipeline"})
		if err != nil || len(list) != 1 {
			t.Fatalf("expected 1 entry, got %+v err=%v", list, err)
		}
		if list[0].Source != "manual" || list[0].Status != "active" || list[0].Translation != "手动流水线" {
			t.Fatalf("manual edit was overwritten by UndoGlossaryBatch: %+v", list[0])
		}
	})

	t.Run("reject_pruned_then_manual_recreate_new_id", func(t *testing.T) {
		st, err := Open(filepath.Join(t.TempDir(), "undo_manual_recreate.sqlite3"), testValidator)
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()

		entry, err := st.UpsertGlossaryEntry(GlossaryUpsert{
			EN:          "checkpoint",
			TargetLang:  "zh-CN",
			Translation: "自动检查点",
			Source:      "auto",
			Status:      "pending",
			Confidence:  0.6,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, batchID, err := st.RejectAllPendingGlossary("zh-CN")
		if err != nil || batchID == "" {
			t.Fatalf("RejectAllPendingGlossary failed: batchID=%q err=%v", batchID, err)
		}

		// Simulate prune deleting the old rejected row.
		if _, err := st.db.Exec(`DELETE FROM glossary_entries WHERE id = ?`, entry.ID); err != nil {
			t.Fatal(err)
		}
		time.Sleep(5 * time.Millisecond)

		recreated, err := st.UpsertGlossaryEntry(GlossaryUpsert{
			EN:          "checkpoint",
			TargetLang:  "zh-CN",
			Translation: "手动存档点",
			Source:      "manual",
			Status:      "active",
			Confidence:  1.0,
		})
		if err != nil {
			t.Fatal(err)
		}
		if recreated.ID == entry.ID {
			t.Fatalf("expected recreated row to have a new ID")
		}

		reverted, err := st.UndoGlossaryBatch(batchID)
		if err != nil {
			t.Fatalf("UndoGlossaryBatch failed: %v", err)
		}
		if reverted != 0 {
			t.Fatalf("expected reverted=0 when term was manually recreated after prune, got %d", reverted)
		}
		list, _, err := st.ListGlossary(GlossaryFilter{TargetLang: "zh-CN", Query: "checkpoint"})
		if err != nil || len(list) != 1 {
			t.Fatalf("expected 1 entry, got %+v err=%v", list, err)
		}
		if list[0].Source != "manual" || list[0].Status != "active" || list[0].Translation != "手动存档点" {
			t.Fatalf("manually recreated entry was overwritten by UndoGlossaryBatch: %+v", list[0])
		}
	})
}

func TestW1Repro_ClearCachePreservesUnrelatedHotLRU(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "clear_hot.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	scopeA := "cloud:ch_aaa:gpt-4o:p1"
	scopeB := "cloud:ch_bbb:claude-3:p1"
	scopeAVariant := scopeA + "-g111111111111"

	if err := st.EnqueueModelCache([]ModelCacheEntry{
		{Source: "alpha sentence", Translation: "甲句", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: scopeA},
		{Source: "alpha variant", Translation: "甲变体", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: scopeAVariant},
		{Source: "beta sentence", Translation: "乙句", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: scopeB},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	// Warm s.hot for all 3 entries.
	for _, pair := range []struct{ src, sc string }{
		{"alpha sentence", scopeA},
		{"alpha variant", scopeAVariant},
		{"beta sentence", scopeB},
	} {
		if _, err := st.LookupBatch(context.Background(), []LookupItem{
			{Source: pair.src, SourceLang: "en", TargetLang: "zh-CN", Domain: "*"},
		}, LookupOptions{Scopes: []string{pair.sc}}); err != nil {
			t.Fatal(err)
		}
	}

	if _, _, err := st.ClearCache(ClearCacheOpts{Scope: scopeA}); err != nil {
		t.Fatal(err)
	}

	keyA := fmt.Sprintf("%x|%s", ModelBaseKey("alpha sentence", "en", "zh-CN"), scopeA)
	keyAV := fmt.Sprintf("%x|%s", ModelBaseKey("alpha variant", "en", "zh-CN"), scopeAVariant)
	keyB := fmt.Sprintf("%x|%s", ModelBaseKey("beta sentence", "en", "zh-CN"), scopeB)

	if _, ok := st.hot.Get(keyA); ok {
		t.Fatalf("expected scopeA key evicted from hot LRU")
	}
	if _, ok := st.hot.Get(keyAV); ok {
		t.Fatalf("expected scopeA glossary variant evicted from hot LRU")
	}
	if _, ok := st.hot.Get(keyB); !ok {
		t.Fatalf("expected unrelated scopeB key preserved in hot LRU after ClearCache(scopeA)")
	}
}

func TestW1Repro_RecordUsageReadYourWrites(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "usage_ryw.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	if err := st.RecordUsage(UsageAttempt{
		Channel:          "cloud",
		ModelKey:         "gpt-4o",
		IsRetry:          true,
		PromptTokens:     100,
		CompletionTokens: 50,
		Chars:            200,
		Estimated:        true,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.RecordUsage(UsageAttempt{
		Channel:          "local",
		ModelKey:         "hunyuan-mt",
		PromptTokens:     40,
		CompletionTokens: 20,
		Chars:            80,
	}); err != nil {
		t.Fatal(err)
	}

	sum, err := st.UsageSummary()
	if err != nil {
		t.Fatal(err)
	}
	if sum.TotalCloudRequests != 1 || sum.TotalCloudRetries != 1 || sum.TotalLocalRequests != 1 ||
		sum.TotalPromptTokens != 140 || sum.TotalCompletionTokens != 70 || sum.EstimatedCount != 1 {
		t.Fatalf("unexpected UsageSummary before flush: %+v", sum)
	}

	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	sumAfter, err := st.UsageSummary()
	if err != nil {
		t.Fatal(err)
	}
	if sumAfter.TotalCloudRequests != 1 || sumAfter.TotalLocalRequests != 1 ||
		sumAfter.TotalPromptTokens != 140 || sumAfter.TotalCompletionTokens != 70 {
		t.Fatalf("unexpected UsageSummary after flush: %+v", sumAfter)
	}

	if err := st.ClearUsage(); err != nil {
		t.Fatal(err)
	}
	sumCleared, err := st.UsageSummary()
	if err != nil {
		t.Fatal(err)
	}
	if sumCleared.TotalCloudRequests != 0 || sumCleared.TotalLocalRequests != 0 || len(sumCleared.Days) != 0 {
		t.Fatalf("expected empty UsageSummary after ClearUsage, got %+v", sumCleared)
	}
}

func BenchmarkLookupBatch(b *testing.B) {
	st, err := Open(filepath.Join(b.TempDir(), "bench.sqlite3"), testValidator)
	if err != nil {
		b.Fatal(err)
	}
	defer st.Close()

	scopePrimary := "cloud:ch_1:gpt-4o:p1"
	scopeFallback := "cloud:ch_2:claude-3:p1"
	const total = 256
	entries := make([]ModelCacheEntry, 0, total)
	items := make([]LookupItem, 0, total)
	for i := 0; i < total; i++ {
		src := fmt.Sprintf("Benchmark paragraph number %d with some technical words like deploy, latency, and %d ms.", i, i+10)
		// Half in primary scope, half missed (forces fallback + norm + template lookup paths).
		if i < total/2 {
			entries = append(entries, ModelCacheEntry{
				Source:      src,
				Translation: fmt.Sprintf("基准段落编号 %d 包含部署、延迟以及 %d ms。", i, i+10),
				SourceLang:  "en",
				TargetLang:  "zh-CN",
				Channel:     "cloud",
				Scope:       scopeFallback,
			})
		}
		items = append(items, LookupItem{
			Source:     src,
			SourceLang: "en",
			TargetLang: "zh-CN",
			Domain:     "https://example.com",
		})
	}
	if err := st.EnqueueModelCache(entries); err != nil {
		b.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		b.Fatal(err)
	}
	st.hot.Clear()

	ctx := context.Background()
	b.Run("cold_256_fallback_any", func(b *testing.B) {
		opts := LookupOptions{Scopes: []string{scopePrimary}, FallbackAny: true}
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			st.hot.Clear()
			if _, err := st.LookupBatch(ctx, items, opts); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("cold_256_exact_scope", func(b *testing.B) {
		opts := LookupOptions{Scopes: []string{scopeFallback}, FallbackAny: false}
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			st.hot.Clear()
			if _, err := st.LookupBatch(ctx, items, opts); err != nil {
				b.Fatal(err)
			}
		}
	})
}
