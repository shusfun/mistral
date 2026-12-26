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

func waitForOperationDone(t *testing.T, a *App, opID string, timeout time.Duration) Operation {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		for _, op := range a.operationSnapshot() {
			if op.ID == opID && op.State != "running" {
				return op
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for operation %s", opID)
	return Operation{}
}

func TestRegressionV0211CurateDefaultAutoAndManualBypass(t *testing.T) {
	// 1) Default AutoAdoptMode must be "auto".
	def := defaultGlossaryCurateConfig()
	if def.AutoAdoptMode != "auto" {
		t.Fatalf("expected default AutoAdoptMode=auto, got %q", def.AutoAdoptMode)
	}
	for _, mode := range []string{"auto", "high_confidence", "all_pending"} {
		c := def
		c.AutoAdoptMode = mode
		if err := validateGlossaryCurateConfig(c); err != nil {
			t.Fatalf("expected mode %q valid, got %v", mode, err)
		}
	}
	bad := def
	bad.AutoAdoptMode = "bogus_mode"
	if err := validateGlossaryCurateConfig(bad); err == nil {
		t.Fatal("expected bogus_mode to fail validation")
	}

	a := fixtureApp(t)
	st := a.ensureTranslationStore()

	// Seed pending glossary terms: 2 real technical terms + 2 everyday words.
	seedPending := func(en, trans string) store.GlossaryEntry {
		t.Helper()
		e, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
			EN:          en,
			TargetLang:  "zh-CN",
			Translation: trans,
			Source:      "auto",
			Status:      "pending",
			Confidence:  0.6,
		})
		if err != nil {
			t.Fatal(err)
		}
		return e
	}
	eTerm1 := seedPending("idempotency", "幂等性")
	eTerm2 := seedPending("WebAssembly", "旧网页汇编")
	eJunk1 := seedPending("writing", "写作")
	eJunk2 := seedPending("subject", "主题")

	var llmCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		llmCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		reply := fmt.Sprintf(`[
			{"id":%d,"action":"adopt","translation":"幂等性","keep_original":false,"confidence":0.95},
			{"id":%d,"action":"adopt","translation":"","keep_original":true,"confidence":0.92},
			{"id":%d,"action":"reject"},
			{"id":%d,"action":"reject"}
		]`, eTerm1.ID, eTerm2.ID, eJunk1.ID, eJunk2.ID)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{"message": map[string]any{"content": "好的，审核结果如下：\n" + reply}}},
			"usage":   map[string]any{"prompt_tokens": 50, "completion_tokens": 40},
		})
	}))
	defer srv.Close()

	addG2CloudChannel(t, a, "ch_v0211", srv.URL, "gpt-review")
	a.mu.Lock()
	a.config.GlossaryCurate = &GlossaryCurateConfig{
		Enabled:           true,
		ChannelID:         "ch_v0211",
		Model:             "gpt-review",
		Frequency:         "daily",
		ScheduleMode:      "idle",
		DailyCallLimit:    20,
		DailyCallLimitSet: true,
		AutoAdoptMode:     "auto",
		ConfidenceMin:     0.85,
	}
	a.mu.Unlock()

	// Seed new cloud cache so background scheduled trigger actually reaches the daily limit check.
	enqueueAndFlushCache(t, a, []store.ModelCacheEntry{
		{Source: "Ensure telemetry idempotency key.", Translation: "确保遥测幂等键。", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_v0211:gpt-review:p"},
		{Source: "Verify telemetry idempotency retry.", Translation: "验证遥测幂等重试。", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_v0211:gpt-review:p"},
	})

	// Exhaust daily call limit: 20/20 today.
	today := time.Now().Format("2006-01-02")
	if _, err := st.RecordGlossaryBatchMeta("op_seed_limit", "zh-CN", "done", "", 20, today, 0); err != nil {
		t.Fatal(err)
	}

	// 2) Background scheduled run MUST still be blocked by daily_limit_reached.
	bgRes := a.runGlossaryCurateSync(context.Background(), "op_bg_capped")
	if bgRes.SkippedReason != "daily_limit_reached" || llmCalls.Load() != 0 {
		t.Fatalf("expected background run skipped by daily_limit_reached with 0 calls, got res=%+v calls=%d", bgRes, llmCalls.Load())
	}

	// 3) Invalid mode must return 400 invalid_json.
	badW := doAdminJSON(t, a, "POST", "/api/v1/glossary/curate/run", map[string]any{"mode": "unknown_mode"})
	if badW.Code != 400 || !strings.Contains(badW.Body.String(), "invalid_json") {
		t.Fatalf("expected 400 invalid_json for bad mode, got %d %s", badW.Code, badW.Body.String())
	}

	// 4) Manual POST with {"mode":"review_pending"} MUST bypass daily_call_limit!
	runW := doAdminJSON(t, a, "POST", "/api/v1/glossary/curate/run", map[string]any{"mode": "review_pending"})
	if runW.Code != 200 {
		t.Fatalf("expected 200 starting manual review_pending, got %d %s", runW.Code, runW.Body.String())
	}
	var runResp struct {
		OK        bool      `json:"ok"`
		Operation Operation `json:"operation"`
	}
	if err := json.Unmarshal(runW.Body.Bytes(), &runResp); err != nil {
		t.Fatal(err)
	}
	op := waitForOperationDone(t, a, runResp.Operation.ID, 5*time.Second)
	if op.State == "failed" || op.Error != "" {
		t.Fatalf("manual review_pending operation failed: %+v", op)
	}
	if !strings.Contains(op.Detail, "已自动采纳 2 条") || !strings.Contains(op.Detail, "驳回杂词 2 条") || !strings.Contains(op.Detail, "用掉 1 次调用") {
		t.Fatalf("unexpected review summary detail: %q", op.Detail)
	}
	if llmCalls.Load() != 1 {
		t.Fatalf("expected 1 LLM call, got %d", llmCalls.Load())
	}

	// Verify DB state: technical terms active, junk rejected, daily_calls incremented to 21.
	active, _, err := st.ListGlossary(store.GlossaryFilter{TargetLang: "zh-CN", Source: "active"})
	if err != nil {
		t.Fatal(err)
	}
	activeMap := map[string]store.GlossaryEntry{}
	for _, e := range active {
		activeMap[e.ENNorm] = e
	}
	if _, ok := activeMap["idempotency"]; !ok {
		t.Fatalf("expected idempotency active, got %+v", active)
	}
	if wa, ok := activeMap["webassembly"]; !ok || !wa.KeepOriginal {
		t.Fatalf("expected webassembly active keep_original=true, got %+v", wa)
	}
	rej, _, err := st.ListGlossary(store.GlossaryFilter{TargetLang: "zh-CN", Source: "rejected"})
	if err != nil {
		t.Fatal(err)
	}
	rejSet := map[string]bool{}
	for _, e := range rej {
		rejSet[e.ENNorm] = true
	}
	if !rejSet["writing"] || !rejSet["subject"] {
		t.Fatalf("expected writing and subject rejected, got %+v", rej)
	}
	curState, err := st.GetGlossaryCurateState()
	if err != nil {
		t.Fatal(err)
	}
	if curState.DailyCalls != 21 {
		t.Fatalf("expected daily_calls incremented to 21, got %d", curState.DailyCalls)
	}

	// 5) Manual POST with {} when no new cache and no pending -> no_pending summary.
	// Advance cursor past our 2 seeded cache items first.
	cur, _ := st.GetGlossaryCursor()
	_, nextCur, _ := st.ReadNewCacheSamplesPage(context.Background(), cur, "zh-CN", 100, true)
	_ = st.SetGlossaryCursor(nextCur)

	noPendW := doAdminJSON(t, a, "POST", "/api/v1/glossary/curate/run", map[string]any{})
	if noPendW.Code != 200 {
		t.Fatalf("expected 200 for empty body curate run, got %d %s", noPendW.Code, noPendW.Body.String())
	}
	var noPendResp struct {
		Operation Operation `json:"operation"`
	}
	_ = json.Unmarshal(noPendW.Body.Bytes(), &noPendResp)
	opNoPend := waitForOperationDone(t, a, noPendResp.Operation.ID, 5*time.Second)
	if opNoPend.Step != "no_pending" || opNoPend.Detail != "没有待确认术语，无需审核" {
		t.Fatalf("expected no_pending summary, got step=%q detail=%q", opNoPend.Step, opNoPend.Detail)
	}

	// 6) Manual POST with {} when no new cache BUT pending exists -> auto transitions to review_pending!
	eAuto := seedPending("circuitbreaker", "熔断器")
	eAutoJunk := seedPending("reached", "到达")
	srvAuto := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		reply := fmt.Sprintf(`[{"id":%d,"action":"adopt","translation":"熔断器","keep_original":false,"confidence":0.94},{"id":%d,"action":"reject"}]`, eAuto.ID, eAutoJunk.ID)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{"message": map[string]any{"content": reply}}},
			"usage":   map[string]any{"prompt_tokens": 20, "completion_tokens": 15},
		})
	}))
	defer srvAuto.Close()
	a.mu.Lock()
	for i := range a.config.Channels {
		if a.config.Channels[i].ID == "ch_v0211" {
			a.config.Channels[i].BaseURL = srvAuto.URL
		}
	}
	a.mu.Unlock()

	autoRunW := doAdminJSON(t, a, "POST", "/api/v1/glossary/curate/run", map[string]any{})
	if autoRunW.Code != 200 {
		t.Fatalf("expected 200 for auto-fallback review, got %d %s", autoRunW.Code, autoRunW.Body.String())
	}
	var autoRunResp struct {
		Operation Operation `json:"operation"`
	}
	_ = json.Unmarshal(autoRunW.Body.Bytes(), &autoRunResp)
	opAuto := waitForOperationDone(t, a, autoRunResp.Operation.ID, 5*time.Second)
	if !strings.Contains(opAuto.Detail, "已自动采纳 1 条") || !strings.Contains(opAuto.Detail, "驳回杂词 1 条") {
		t.Fatalf("expected auto fallback to review pending, got %+v", opAuto)
	}
}

func TestRegressionV0211CacheStatsModelLabel(t *testing.T) {
	a := fixtureApp(t)
	localScope := "local:265b2e615a7dc9b06c435dc878829ad99a512ba2:4383ac0c3c8e476de98ff979c2a3f069f8c4fb385e7860cf2d28da896cc477c7:qingyi-paragraph-v3-hunyuan-mt-1"
	localModelHash := "265b2e615a7dc9b06c435dc878829ad99a512ba2:4383ac0c3c8e476de98ff979c2a3f069f8c4fb385e7860cf2d28da896cc477c7"
	cloudScope := "cloud:ch_1:gpt-4o-mini:qingyi-paragraph-v3"
	readableLocalScope := "local:my-local-model:qingyi-paragraph-v3"

	enqueueAndFlushCache(t, a, []store.ModelCacheEntry{
		{Source: "Hash local source one.", Translation: "哈希本地译文一", SourceLang: "en", TargetLang: "zh-CN", Channel: "local", Scope: localScope},
		{Source: "Cloud source one.", Translation: "云端译文一", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: cloudScope},
		{Source: "Readable local source.", Translation: "可读本地译文", SourceLang: "en", TargetLang: "zh-CN", Channel: "local", Scope: readableLocalScope},
	})

	fetchScopes := func() map[string]map[string]any {
		t.Helper()
		w := doAdminJSON(t, a, "GET", "/api/v1/cache/stats", nil)
		if w.Code != 200 {
			t.Fatalf("cache stats failed: %d %s", w.Code, w.Body.String())
		}
		var resp struct {
			Scopes []map[string]any `json:"scopes"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		out := make(map[string]map[string]any, len(resp.Scopes))
		for _, sc := range resp.Scopes {
			key, _ := sc["scope"].(string)
			out[key] = sc
		}
		return out
	}

	// Case 1: current local model is empty -> extract family name from scope.
	a.mu.Lock()
	a.config.Model = ""
	a.mu.Unlock()
	scopes := fetchScopes()
	hs := scopes[localScope]
	if hs == nil {
		t.Fatalf("missing local hash scope in %+v", scopes)
	}
	if hs["model"] != localModelHash {
		t.Fatalf("raw model must stay %q for ClearCache compat, got %v", localModelHash, hs["model"])
	}
	if hs["model_label"] != "hunyuan-mt-1" {
		t.Fatalf("expected model_label=hunyuan-mt-1, got %v", hs["model_label"])
	}
	if cs := scopes[cloudScope]; cs == nil || cs["model_label"] != "gpt-4o-mini" {
		t.Fatalf("expected cloud model_label=gpt-4o-mini, got %+v", cs)
	}
	if rs := scopes[readableLocalScope]; rs == nil || rs["model_label"] != "my-local-model" {
		t.Fatalf("expected readable local model_label=my-local-model, got %+v", rs)
	}

	// Case 2: current local model configured -> prefer readable currentLocalModel.
	a.mu.Lock()
	a.config.Model = "HY-MT1.5-1.8B-Q4_K_M.gguf"
	a.mu.Unlock()
	scopes2 := fetchScopes()
	hs2 := scopes2[localScope]
	if hs2["model"] != localModelHash {
		t.Fatalf("raw model must remain hash, got %v", hs2["model"])
	}
	if hs2["model_label"] != "HY-MT1.5-1.8B-Q4_K_M.gguf" {
		t.Fatalf("expected model_label=HY-MT1.5-1.8B-Q4_K_M.gguf, got %v", hs2["model_label"])
	}

	// Verify -tv2 suffix stripping directly.
	if got := formatCacheModelLabel("local", localModelHash, localScope+"-tv2", ""); got != "hunyuan-mt-1" {
		t.Fatalf("expected -tv2 stripped to hunyuan-mt-1, got %q", got)
	}
}
