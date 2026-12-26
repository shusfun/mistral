package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/shusfun/mistral/internal/store"
)

func TestG2GlossaryInflectionAndLongestMatch(t *testing.T) {
	entries := []store.GlossaryEntry{
		{EN: "lane", ENNorm: "lane", TargetLang: "zh-CN", Translation: "泳道", Source: "manual", Status: "active"},
		{EN: "service lane", ENNorm: "service lane", TargetLang: "zh-CN", Translation: "服务泳道", Source: "manual", Status: "active"},
		{EN: "contract", ENNorm: "contract", TargetLang: "zh-CN", Translation: "契约", Source: "manual", Status: "active"},
		{EN: "policy", ENNorm: "policy", TargetLang: "zh-CN", Translation: "策略", Source: "manual", Status: "active"},
		{EN: "box", ENNorm: "box", TargetLang: "zh-CN", Translation: "框", Source: "manual", Status: "active"},
		{EN: "route", ENNorm: "route", TargetLang: "zh-CN", Translation: "路由", Source: "manual", Status: "active"},
		{EN: "stop", ENNorm: "stop", TargetLang: "zh-CN", Translation: "停止", Source: "manual", Status: "active"},
		{EN: "runner", ENNorm: "runner", TargetLang: "zh-CN", Translation: "运行器", Source: "manual", Status: "active"},
		{EN: "Qingyi", ENNorm: "qingyi", TargetLang: "zh-CN", KeepOriginal: true, Source: "manual", Status: "active"},
		{EN: "envelope", ENNorm: "envelope", TargetLang: "zh-CN", Translation: "包络", Source: "seed", Status: "pending"},
	}
	idx := buildGlossaryLangIndex(entries)

	// Whole-word, case-insensitive, inflection (s/es/ies/-ing/-ed), longest-first, ignore pending.
	src := "The Service Lanes run contracts, policies, boxes, routing, stopped runners, Qingyi, and an envelope. Policywise subcontract."
	matched := idx.match(src)

	got := make(map[string]string, len(matched))
	for _, m := range matched {
		got[m.ENNorm] = m.Translation
		if m.KeepOriginal {
			got[m.ENNorm] = "<KEEP>"
		}
	}

	want := map[string]string{
		"service lane": "服务泳道",
		"contract":     "契约",
		"policy":       "策略",
		"box":          "框",
		"route":        "路由",
		"stop":         "停止",
		"runner":       "运行器",
		"qingyi":       "<KEEP>",
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("match[%q] = %q, want %q (all=%v)", k, got[k], v, got)
		}
	}
	// "lane" must NOT match separately because "service lane" is longest-first.
	if _, hasLane := got["lane"]; hasLane {
		t.Errorf("shorter term 'lane' must not match when 'service lane' covers it")
	}
	// pending entry must NOT match.
	if _, hasEnv := got["envelope"]; hasEnv {
		t.Errorf("pending entry 'envelope' must not match")
	}
	// "Policywise" / "subcontract" must NOT match substring.
	if len(matched) != len(want) {
		t.Errorf("matched count = %d, want %d (%v)", len(matched), len(want), matched)
	}
}

func TestG2GlossaryPromptAndScopeIsolationAndStats(t *testing.T) {
	a := fixtureApp(t)

	var seenPrompts []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if len(req.Messages) > 0 {
			seenPrompts = append(seenPrompts, req.Messages[0].Content)
		}
		w.Header().Set("Content-Type", "application/json")
		// Intentionally omit "契约" to verify NO retry and term_missed stat incremented.
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"这个合同已经就绪。"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`))
	}))
	defer srv.Close()

	ch := Channel{
		ID:       "ch_g2",
		Label:    "G2 Cloud",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  srv.URL,
		APIKey:   "sk-g2-test",
		Model:    "gpt-g2",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}
	a.mu.Lock()
	a.config.Channels = []Channel{ch}
	a.config.RouteOrder = []string{ch.ID}
	a.config.ColdStartFastlane = false
	a.mu.Unlock()

	// Seeded manual entries include contract=契约, lane=泳道, envelope=包络, runner=运行器.
	// 1. Segment with NO glossary hits: prompt unchanged, scope unchanged.
	plainSrc := "Hello plain morning world."
	plainPrompt, err := BuildCloudTranslationPrompt(ch.Model, []string{plainSrc}, "zh-CN", nil, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	wantDefault, err := BuildTranslationPrompt(ch.Model, []string{plainSrc}, "zh-CN")
	if err != nil {
		t.Fatal(err)
	}
	if plainPrompt != wantDefault {
		t.Fatalf("prompt changed without glossary hit:\ngot:  %+v\nwant: %+v", plainPrompt, wantDefault)
	}
	baseScope := channelCacheScope(ch)
	if got := glossaryScopeWithMatches(baseScope, nil); got != baseScope {
		t.Fatalf("scope changed without glossary hit: got %q want %q", got, baseScope)
	}

	// 2. Segment hitting contract: prompt appends single line; scope changes.
	hitSrc := "Validate the contract before merge."
	res := doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
		"text":        hitSrc,
		"source_lang": "en",
		"target_lang": "zh-CN",
		"routing":     "cloud-only",
	})
	if res.Code != 200 {
		t.Fatalf("translate failed: %d %s", res.Code, res.Body.String())
	}
	if len(seenPrompts) != 1 {
		t.Fatalf("expected exactly 1 cloud call (no retry on missing glossary term), got %d", len(seenPrompts))
	}
	if !strings.Contains(seenPrompts[0], "术语：contract=契约") {
		t.Fatalf("expected glossary line in prompt, got: %q", seenPrompts[0])
	}
	if strings.Contains(seenPrompts[0], "lane=泳道") {
		t.Fatalf("unmatched term lane must not appear in prompt: %q", seenPrompts[0])
	}

	// Verify term_missed stat recorded.
	statsW := doAdminJSON(t, a, "GET", "/api/v1/stats?window=today", nil)
	if statsW.Code != 200 {
		t.Fatalf("stats failed: %d %s", statsW.Code, statsW.Body.String())
	}
	if !strings.Contains(statsW.Body.String(), `"term_missed":1`) {
		t.Fatalf("expected term_missed=1 in stats, got: %s", statsW.Body.String())
	}

	// Verify changing contract translation changes ONLY scope of segments containing contract.
	mBefore := a.matchGlossary("zh-CN", hitSrc)
	mOtherBefore := a.matchGlossary("zh-CN", "Check the lane status.")
	sHitBefore := glossaryScopeWithMatches(baseScope, mBefore)
	sOtherBefore := glossaryScopeWithMatches(baseScope, mOtherBefore)
	if sHitBefore == baseScope || sOtherBefore == baseScope {
		t.Fatalf("expected glossary digest suffix on matched scopes")
	}

	saveW := doAdminJSON(t, a, "POST", "/api/v1/glossary/save", map[string]any{
		"en":          "contract",
		"target_lang": "zh-CN",
		"translation": "协议契约",
	})
	if saveW.Code != 200 {
		t.Fatalf("glossary save failed: %d %s", saveW.Code, saveW.Body.String())
	}
	sHitAfter := glossaryScopeWithMatches(baseScope, a.matchGlossary("zh-CN", hitSrc))
	sOtherAfter := glossaryScopeWithMatches(baseScope, a.matchGlossary("zh-CN", "Check the lane status."))
	if sHitAfter == sHitBefore {
		t.Fatalf("expected scope change for modified term segment")
	}
	if sOtherAfter != sOtherBefore {
		t.Fatalf("unrelated segment scope must not change: before=%q after=%q", sOtherBefore, sOtherAfter)
	}
}

func TestG2GlossaryManualProtectionAndLimit(t *testing.T) {
	a := fixtureApp(t)
	st := a.ensureTranslationStore()
	if st == nil {
		t.Fatal("store nil")
	}

	// Manual entry "contract" -> "契约" cannot be overwritten by auto or seed.
	batchRes, err := st.ApplyCurateBatch(context.Background(), store.CurateBatchInput{
		TargetLang: "zh-CN",
		Items: []store.CurateItemDecision{
			{EN: "contract", Translation: "合同", Confidence: 0.99, Status: "active"},
		},
		AutoAdoptMode: "high_confidence",
		ConfidenceMin: 0.85,
	})
	if err != nil {
		t.Fatalf("ApplyCurateBatch failed: %v", err)
	}
	if batchRes.AddedCount != 0 || batchRes.UpdatedCount != 0 {
		t.Fatalf("manual entry must never be modified by auto curation: %+v", batchRes)
	}
	entries, _, err := st.ListGlossary(store.GlossaryFilter{TargetLang: "zh-CN", Query: "contract"})
	if err != nil || len(entries) != 1 || entries[0].Translation != "契约" || entries[0].Source != "manual" {
		t.Fatalf("manual entry corrupted: err=%v entries=%+v", err, entries)
	}

	// Seed import must also skip manual entries.
	impW := doAdminJSON(t, a, "POST", "/api/v1/glossary/import", map[string]any{
		"target_lang": "zh-CN",
		"format":      "text",
		"text":        "contract=合同\nwidget=小组件\nkeepword=保留原文",
	})
	if impW.Code != 200 {
		t.Fatalf("seed import failed: %d %s", impW.Code, impW.Body.String())
	}
	entries, _, _ = st.ListGlossary(store.GlossaryFilter{TargetLang: "zh-CN", Query: "contract"})
	if len(entries) != 1 || entries[0].Translation != "契约" {
		t.Fatalf("seed import overwrote manual entry: %+v", entries)
	}
	wEntries, _, _ := st.ListGlossary(store.GlossaryFilter{TargetLang: "zh-CN", Query: "widget"})
	if len(wEntries) != 1 || wEntries[0].Source != "seed" || wEntries[0].Status != "pending" {
		t.Fatalf("expected seed pending widget: %+v", wEntries)
	}
	kEntries, _, _ := st.ListGlossary(store.GlossaryFilter{TargetLang: "zh-CN", Query: "keepword"})
	if len(kEntries) != 1 || !kEntries[0].KeepOriginal || kEntries[0].Status != "pending" {
		t.Fatalf("expected seed keep_original pending: %+v", kEntries)
	}

	// Fill up to 2000 active/pending entries, verify 2001st is rejected with glossary_limit_reached.
	cur, err := st.CountGlossaryActiveOrPending()
	if err != nil {
		t.Fatal(err)
	}
	for i := cur; i < store.MaxGlossaryEntries; i++ {
		if _, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
			EN:          fmt.Sprintf("g2term%d", i),
			TargetLang:  "zh-CN",
			Translation: "术语",
			Source:      "manual",
			Status:      "active",
		}); err != nil {
			t.Fatalf("insert %d failed: %v", i, err)
		}
	}
	overW := doAdminJSON(t, a, "POST", "/api/v1/glossary/save", map[string]any{
		"en":          "g2overflowterm",
		"target_lang": "zh-CN",
		"translation": "溢出",
	})
	if overW.Code != 400 || !strings.Contains(overW.Body.String(), "glossary_limit_reached") {
		t.Fatalf("expected 400 glossary_limit_reached, got %d %s", overW.Code, overW.Body.String())
	}
}
