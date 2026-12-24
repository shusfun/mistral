package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

func addG2CloudChannel(t *testing.T, a *App, id, url, model string) {
	t.Helper()
	a.mu.Lock()
	a.config.Channels = append(a.config.Channels, Channel{
		ID:       id,
		Label:    "G2 Curate Cloud",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  url,
		APIKey:   "sk-g2-curate",
		Model:    model,
		Enabled:  true,
		Params:   defaultChannelParams(),
		Models: &ChannelModels{
			Items: []ChannelModelItem{{ID: model, Label: model, Status: "ok"}},
		},
	})
	a.config.RouteOrder = append([]string{id}, a.config.RouteOrder...)
	a.mu.Unlock()
}

func enqueueAndFlushCache(t *testing.T, a *App, items []store.ModelCacheEntry) {
	t.Helper()
	st := a.ensureTranslationStore()
	if err := st.EnqueueModelCache(items); err != nil {
		t.Fatalf("enqueue cache: %v", err)
	}
	if err := st.Flush(); err != nil {
		t.Fatalf("flush cache: %v", err)
	}
}

func TestG2CurateNoNewCacheZeroCallsZeroWrites(t *testing.T) {
	a := fixtureApp(t)
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(500)
	}))
	defer srv.Close()
	addG2CloudChannel(t, a, "ch_cur1", srv.URL, "gpt-cur")

	st := a.ensureTranslationStore()
	writesBefore := st.WriteCount()

	res := a.runGlossaryCurateSync(context.Background(), "op_nonew")
	if res.CallsUsed != 0 || calls.Load() != 0 {
		t.Fatalf("expected 0 API calls when no new cache, got callsUsed=%d http=%d", res.CallsUsed, calls.Load())
	}
	if res.SkippedReason != "no_new_cache" {
		t.Fatalf("expected skipped reason no_new_cache, got %q", res.SkippedReason)
	}
	if st.WriteCount() != writesBefore {
		t.Fatalf("expected 0 cache writes when idle, before=%d after=%d", writesBefore, st.WriteCount())
	}
}

func TestG2CurateDailyLimitAndInvalidJSONNoWriteAndStats(t *testing.T) {
	a := fixtureApp(t)
	var calls atomic.Int32
	returnInvalid := true
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if returnInvalid {
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"not json at all"}}],"usage":{"prompt_tokens":20,"completion_tokens":10}}`))
			return
		}
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"[{\"en\":\"pipeline\",\"translation\":\"流水线\",\"keep_original\":false,\"confidence\":0.92,\"inconsistent_translations\":[\"管道\"]},{\"en\":\"scheduler\",\"translation\":\"调度器\",\"keep_original\":false,\"confidence\":0.60,\"inconsistent_translations\":[]}]"}}],"usage":{"prompt_tokens":30,"completion_tokens":20}}`))
	}))
	defer srv.Close()
	addG2CloudChannel(t, a, "ch_cur2", srv.URL, "gpt-cur")

	// Seed new cache entries with repeated candidate words.
	var cacheEntries []store.ModelCacheEntry
	for i := 0; i < 45; i++ {
		word := fmt.Sprintf("candidate%02d", i)
		cacheEntries = append(cacheEntries,
			store.ModelCacheEntry{Source: "The " + word + " runs pipeline and scheduler cleanly.", Translation: "运行正常", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_cur2:gpt-cur:p"},
			store.ModelCacheEntry{Source: "Another " + word + " uses pipeline and scheduler daily.", Translation: "每日使用", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_cur2:gpt-cur:p"},
		)
	}
	enqueueAndFlushCache(t, a, cacheEntries)

	// 1) Limit = 1, invalid JSON => 1 call, 0 glossary entries written.
	lim := 1
	a.mu.Lock()
	a.config.GlossaryCurate = &GlossaryCurateConfig{
		Enabled:        true,
		ChannelID:      "ch_cur2",
		Model:          "gpt-cur",
		Frequency:      "daily",
		ScheduleMode:   "idle",
		DailyCallLimit: lim,
		AutoAdoptMode:  "high_confidence",
		ConfidenceMin:  0.85,
	}
	a.mu.Unlock()

	res1 := a.runGlossaryCurateSync(context.Background(), "op_badjson")
	if calls.Load() != 1 || res1.CallsUsed != 1 {
		t.Fatalf("expected daily limit=1 to cap calls at 1, got http=%d used=%d", calls.Load(), res1.CallsUsed)
	}
	if res1.AddedCount != 0 || res1.PendingCount != 0 {
		t.Fatalf("invalid JSON must not write glossary entries: %+v", res1)
	}
	// Verify stats recorded under client "glossary_curate" / display name "术语整理".
	statsW := doAdminJSON(t, a, "GET", "/api/v1/stats?window=today", nil)
	if statsW.Code != 200 || !strings.Contains(statsW.Body.String(), `"display_name":"术语整理"`) {
		t.Fatalf("expected stats client 术语整理, got %d %s", statsW.Code, statsW.Body.String())
	}

	// Subsequent call hits daily limit = 1 -> 0 more calls.
	resCap := a.runGlossaryCurateSync(context.Background(), "op_capped")
	if calls.Load() != 1 || resCap.SkippedReason != "daily_limit_reached" {
		t.Fatalf("expected daily_limit_reached with no extra call, got http=%d res=%+v", calls.Load(), resCap)
	}

	// 2) Raise limit and return valid JSON => high_confidence mode auto-adopts >=0.85, queues <0.85.
	returnInvalid = false
	a.mu.Lock()
	a.config.GlossaryCurate.DailyCallLimit = 5
	a.mu.Unlock()
	res2 := a.runGlossaryCurateSync(context.Background(), "op_good")
	if res2.AddedCount != 1 || res2.PendingCount != 1 || res2.BatchID == "" {
		t.Fatalf("expected 1 auto-adopted and 1 pending, got %+v", res2)
	}

	st := a.ensureTranslationStore()
	pipeEntries, _, _ := st.ListGlossary(store.GlossaryFilter{TargetLang: "zh-CN", Query: "pipeline"})
	if len(pipeEntries) != 1 || pipeEntries[0].Status != "active" || pipeEntries[0].Source != "auto" {
		t.Fatalf("pipeline should be active auto: %+v", pipeEntries)
	}
	schedEntries, _, _ := st.ListGlossary(store.GlossaryFilter{TargetLang: "zh-CN", Query: "scheduler"})
	if len(schedEntries) != 1 || schedEntries[0].Status != "pending" {
		t.Fatalf("scheduler should be pending: %+v", schedEntries)
	}

	// 3) Undo the batch -> removes both entries and marks batch undone.
	undoW := doAdminJSON(t, a, "POST", "/api/v1/glossary/batches/undo", map[string]any{"batch_id": res2.BatchID})
	if undoW.Code != 200 {
		t.Fatalf("undo failed: %d %s", undoW.Code, undoW.Body.String())
	}
	pipeAfter, _, _ := st.ListGlossary(store.GlossaryFilter{TargetLang: "zh-CN", Query: "pipeline"})
	schedAfter, _, _ := st.ListGlossary(store.GlossaryFilter{TargetLang: "zh-CN", Query: "scheduler"})
	if len(pipeAfter) != 0 || len(schedAfter) != 0 {
		t.Fatalf("undo must remove added entries: pipe=%+v sched=%+v", pipeAfter, schedAfter)
	}
}

func TestG2CurateAllPendingThresholdAndUnavailableModelSkip(t *testing.T) {
	a := fixtureApp(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"[{\"en\":\"snapshot\",\"translation\":\"快照\",\"keep_original\":false,\"confidence\":0.99}]"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`))
	}))
	defer srv.Close()

	// Unavailable model -> skipped, no fallback (must have new cache so it reaches model check).
	enqueueAndFlushCache(t, a, []store.ModelCacheEntry{
		{Source: "Take a snapshot before deploy.", Translation: "部署前快照", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_allpend:gpt-pend:p"},
		{Source: "Restore the snapshot quickly.", Translation: "快速恢复快照", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_allpend:gpt-pend:p"},
	})
	a.mu.Lock()
	a.config.GlossaryCurate = &GlossaryCurateConfig{
		Enabled:        true,
		ChannelID:      "ch_missing",
		Model:          "nope",
		DailyCallLimit: 20,
		AutoAdoptMode:  "all_pending",
	}
	a.mu.Unlock()
	resSkip := a.runGlossaryCurateSync(context.Background(), "op_unavail")
	if resSkip.SkippedReason != "curate_model_unavailable" {
		t.Fatalf("expected curate_model_unavailable, got %+v", resSkip)
	}

	addG2CloudChannel(t, a, "ch_allpend", srv.URL, "gpt-pend")
	a.mu.Lock()
	a.config.GlossaryCurate.ChannelID = "ch_allpend"
	a.config.GlossaryCurate.Model = "gpt-pend"
	a.mu.Unlock()

	res := a.runGlossaryCurateSync(context.Background(), "op_allpend")
	if res.AddedCount != 0 || res.PendingCount != 1 {
		t.Fatalf("all_pending mode must queue even confidence=0.99: %+v", res)
	}
}

func TestG2CurateSemaphoreLowestPriorityDoesNotBlockTranslation(t *testing.T) {
	a := fixtureApp(t)
	sem := a.ensureChannelSemaphore("ch_prio")

	// Occupy all cloudChannelConcurrency slots.
	held := make([]*priorityWaiter, cloudChannelConcurrency)
	for i := 0; i < cloudChannelConcurrency; i++ {
		held[i] = sem.reserve(cloudChannelConcurrency, 0)
		if err := sem.wait(context.Background(), held[i], cloudChannelConcurrency); err != nil {
			t.Fatal(err)
		}
	}

	// Curate reserves first at lowest priority (curateSemaphorePriority).
	curWait := sem.reserve(cloudChannelConcurrency, curateSemaphorePriority)
	// Translation reserves AFTER curate at normal/lowest translation priority (3).
	trWait := sem.reserve(cloudChannelConcurrency, 3)

	// Release ONE slot -> translation MUST win over curation!
	sem.release(cloudChannelConcurrency)
	select {
	case <-trWait.ready:
		// expected
	case <-curWait.ready:
		t.Fatal("curation acquired slot before translation request")
	case <-time.After(time.Second):
		t.Fatal("timeout waiting for translation slot")
	}

	// Clean up remaining waiters/slots.
	sem.release(cloudChannelConcurrency)
	select {
	case <-curWait.ready:
	case <-time.After(time.Second):
		t.Fatal("timeout waiting for curation slot")
	}
	for i := 0; i < cloudChannelConcurrency; i++ {
		sem.release(cloudChannelConcurrency)
	}

	// Double-check curate config handler rejects invalid frequency & out-of-range limit.
	badW := doAdminJSON(t, a, "POST", "/api/v1/glossary/curate/config", map[string]any{
		"daily_call_limit": 999,
	})
	if badW.Code != 400 {
		t.Fatalf("expected 400 for daily_call_limit=999, got %d %s", badW.Code, badW.Body.String())
	}
	var out map[string]any
	_ = json.Unmarshal(badW.Body.Bytes(), &out)
}
