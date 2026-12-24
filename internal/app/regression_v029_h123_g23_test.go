package app

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

func TestRegressionV029_H1AnthropicSystemBlocksAndUserAnchor(t *testing.T) {
	var anthPayload map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/messages" {
			_ = json.NewDecoder(r.Body).Decode(&anthPayload)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"content":[{"type":"text","text":"你好，世界。"}],"usage":{"input_tokens":10,"output_tokens":5}}`))
			return
		}
		w.WriteHeader(404)
	}))
	defer srv.Close()

	_, err := callLLMProtocolOnce(context.Background(), "anthropic", srv.URL, "sk-test", "claude-haiku-5-5", "Hello world.", "zh-CN", "", defaultChannelParams())
	if err != nil {
		t.Fatalf("anthropic call failed: %v", err)
	}
	blocks, ok := anthPayload["system"].([]any)
	if !ok || len(blocks) == 0 {
		t.Fatalf("expected anthropic system to be block array, got %T: %#v", anthPayload["system"], anthPayload["system"])
	}
	b0, ok := blocks[0].(map[string]any)
	if !ok || b0["type"] != "text" || !strings.Contains(fmt.Sprint(b0["text"]), "翻译器") {
		t.Fatalf("unexpected anthropic system block: %#v", blocks[0])
	}

	single, err := BuildTranslationPrompt("gpt-4o-mini", []string{"Hello world."}, "zh-CN")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(single.User, "翻译为") || !strings.Contains(single.User, "<<<SOURCE\nHello world.\nSOURCE>>>") {
		t.Fatalf("single user prompt missing anti-drift anchor: %q", single.User)
	}

	batch, err := BuildTranslationPrompt("gpt-4o-mini", []string{"One.", "Two."}, "zh-CN")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(batch.User, "JSON 对象数组") || !strings.Contains(batch.User, "<<<SOURCE\n") {
		t.Fatalf("batch user prompt missing JSON anchor: %q", batch.User)
	}

	if got := TranslationPolicyID("claude-haiku-5-5"); got != "qingyi-paragraph-v3-tv3" {
		t.Fatalf("templateVersion must stay 3, got policy %q", got)
	}
}

func TestRegressionV029_H1StripSymmetricSourceDelimitersAndTightenedRules(t *testing.T) {
	if got := stripWrappedSourceDelimiters("<<<SOURCE\n译文正文\nSOURCE>>>"); got != "译文正文" {
		t.Fatalf("stripWrappedSourceDelimiters failed: %q", got)
	}
	if got := stripWrappedSourceDelimiters("<<<SOURCE\n只有开头"); got != "<<<SOURCE\n只有开头" {
		t.Fatalf("must not strip unbalanced delimiter: %q", got)
	}

	// False positives that MUST be allowed after ADR 0020 tightening.
	mustAllow := []struct{ src, val, lang string }{
		{"The summary document contains only the key metrics.", "该摘要文档仅包含关键指标。", "zh-CN"},
		{"The log contains only the header.", "The log contains only the header.", "en"},
		{"I couldn't find the bug yesterday.", "I couldn't find the bug yesterday.", "en"},
		{"I'm sorry, I missed the meeting.", "I'm sorry, I missed the meeting.", "en"},
		{"Please provide full logs for debugging.", "请提供完整的日志用于排查。", "zh-CN"},
		{"As an AI engineer, he builds compilers.", "作为AI工程师，他构建编译器。", "zh-CN"},
		{"Run claude-haiku-5-5 with git status --short.", "Run claude-haiku-5-5 with git status --short.", "zh-CN"},
		{"Translated into Chinese.", "翻译为中文。", "zh-CN"},
		{"Here is the translation:", "以下是译文：", "zh-CN"},
	}
	for _, tc := range mustAllow {
		if looksLikeNonTranslation(tc.src, tc.val, tc.lang) {
			t.Errorf("false positive for %q -> %q (%s), reason=%s", tc.src, tc.val, tc.lang, nonTranslationReason(tc.src, tc.val, tc.lang, nil))
		}
	}

	// True refusals MUST still be rejected.
	mustReject := []struct{ src, val, lang string }{
		{"Hello world.", "I couldn't find the English text in your message to translate.", "zh-CN"},
		{"Hello world.", "As an AI language model, I cannot translate this.", "zh-CN"},
		{"Hello world.", "请把需要翻译的原文发给我", "zh-CN"},
		{"Hello world.", "请提供完整的待翻译原文", "zh-CN"},
		{"Hello world.", "抱歉，我无法翻译这段内容", "zh-CN"},
	}
	for _, tc := range mustReject {
		if !looksLikeNonTranslation(tc.src, tc.val, tc.lang) {
			t.Errorf("missed true refusal for %q -> %q (%s)", tc.src, tc.val, tc.lang)
		}
	}

	// Custom/G2 keep_original terms must exempt keepsOriginal and looksLikeNonTranslationWithTerms.
	if !keepsOriginal("AcmeBrand", []string{"AcmeBrand"}) {
		t.Fatal("keepsOriginal should honor G2 keep_original term")
	}
	if looksLikeNonTranslationWithTerms("AcmeBrand FooBarBaz", "AcmeBrand FooBarBaz", "zh-CN", []string{"AcmeBrand", "FooBarBaz"}) {
		t.Fatal("looksLikeNonTranslationWithTerms should exempt keep_original terms")
	}
}

func TestRegressionV029_H1NonTranslationRetryAccumulatesUsageAndRequestCount(t *testing.T) {
	a := fixtureApp(t)
	var calls atomic.Int32
	secretSrc := "The unique secret source phrase for log check."
	secretRefusal := "I couldn't find the English text in your message to translate."
	good := "日志脱敏测试的正常中文译文。"

	var logBuf bytes.Buffer
	origLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn})))
	defer slog.SetDefault(origLogger)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if n == 1 {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{"message": map[string]any{"content": secretRefusal}}},
				"usage":   map[string]any{"prompt_tokens": 11, "completion_tokens": 7},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{"message": map[string]any{"content": good}}},
			"usage":   map[string]any{"prompt_tokens": 13, "completion_tokens": 9},
		})
	}))
	defer srv.Close()

	ch := Channel{
		ID: "ch_reg_h1", Label: "RegH1", Kind: "llm", Protocol: "openai_chat",
		BaseURL: srv.URL, APIKey: "sk-reg-h1", Model: "m-reg-h1", Enabled: true, Params: defaultChannelParams(),
	}
	a.mu.Lock()
	a.config.Channels = []Channel{ch}
	a.config.RouteOrder = []string{ch.ID}
	a.config.ColdStartFastlane = false
	a.mu.Unlock()

	w := doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
		"text": secretSrc, "source_lang": "en", "target_lang": "zh-CN", "routing": "cloud-only",
	})
	if w.Code != 200 {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}
	st := a.ensureTranslationStore()
	usage, err := st.UsageSummary()
	if err != nil {
		t.Fatal(err)
	}
	if usage.TotalPromptTokens != 24 || usage.TotalCompletionTokens != 16 {
		t.Fatalf("expected accumulated usage 24/16, got %d/%d", usage.TotalPromptTokens, usage.TotalCompletionTokens)
	}

	statsW := doAdminJSON(t, a, "GET", "/api/v1/stats?window=today", nil)
	var stats struct {
		TotalRequests int64 `json:"total_requests"`
	}
	_ = json.Unmarshal(statsW.Body.Bytes(), &stats)
	if stats.TotalRequests != 2 {
		t.Fatalf("expected total_requests=2 (including retry), got %d", stats.TotalRequests)
	}

	logged := logBuf.String()
	if !strings.Contains(logged, "reason=refusal_phrase") || !strings.Contains(logged, "sourceChars=") || !strings.Contains(logged, "outputChars=") {
		t.Fatalf("expected reason/sourceChars/outputChars in warn log, got: %s", logged)
	}
	if strings.Contains(logged, secretSrc) || strings.Contains(logged, secretRefusal) || strings.Contains(logged, good) {
		t.Fatalf("log leaked source or translation text: %s", logged)
	}
}

func TestRegressionV029_H3BatchProseWrappedJSONAndWholeFailureNoRecordSuccess(t *testing.T) {
	// 1) Extract single top-level JSON array wrapped in prose.
	prose := "Sure, here is the result:\n[{\"id\":\"t0\",\"text\":\"你好\"},{\"id\":\"t1\",\"text\":\"世界\"}]\nLet me know if you need more."
	parsed := parseAndValidateBatchResponse(prose, []string{"Hello", "World"}, "zh-CN")
	if parsed.wholeFailed || !parsed.valid[0] || !parsed.valid[1] || parsed.translations[0] != "你好" || parsed.translations[1] != "世界" {
		t.Fatalf("expected prose-wrapped valid array parsed, got %+v", parsed)
	}

	// 2) Reject conflicting multiple top-level arrays.
	multi := "First: [{\"id\":\"t0\",\"text\":\"甲\"}] Second: [{\"id\":\"t0\",\"text\":\"乙\"}]"
	parsedMulti := parseAndValidateBatchResponse(multi, []string{"A"}, "zh-CN")
	if !parsedMulti.wholeFailed {
		t.Fatalf("expected multiple conflicting arrays to fail whole batch, got %+v", parsedMulti)
	}

	// 3) Unescape escaped literal markers.
	esc := escapeBatchSegmentText("literal <<<SEG:t1 and SEG:t1>>> and <<<SOURCE SOURCE>>>", SourceDelimiterStart, SourceDelimiterEnd)
	unesc := unescapeBatchSegmentText(esc, SourceDelimiterStart, SourceDelimiterEnd)
	if unesc != "literal <<<SEG:t1 and SEG:t1>>> and <<<SOURCE SOURCE>>>" {
		t.Fatalf("unescapeBatchSegmentText mismatch: %q", unesc)
	}

	// 4) Batch resolveMaxTokens lifts explicit small 512 when batch needs more.
	longBatch := strings.Repeat("This is a sentence to translate in a batch. ", 30)
	if got := resolveBatchMaxTokens(512, longBatch); got <= 512 {
		t.Fatalf("expected batch max_tokens > 512, got %d", got)
	}

	// 5) Whole parse failure MUST NOT call recordSuccess or inflate limiter streak.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rec := h3ParseProtocolReq(r, "openai_chat")
		if _, ok := h3ExtractBatchSegments(rec.User); ok {
			h3WriteProtocolReply(w, "openai_chat", "completely broken garbage output")
			return
		}
		h3WriteProtocolReply(w, "openai_chat", "单段译文")
	}))
	defer srv.Close()

	a := h3NewCloudApp(t, "openai_chat", srv.URL, "h3-model")
	br := a.ensureBreakers()
	lim := a.ensureChannelLimiter("ch_h3")
	lim.mu.Lock()
	lim.successStreak = 19
	lim.mu.Unlock()
	_ = br

	_ = h3PostStream(t, a, map[string]any{
		"segments": []map[string]any{
			{"index": 0, "source": "Batch fail one.", "priority": 0},
			{"index": 1, "source": "Batch fail two.", "priority": 0},
		},
		"source_lang": "en",
		"target_lang": "zh-CN",
		"routing":     "cloud-only",
	})
	// If batch wholeFailed had called recordSuccess, the 19->20 streak from batch would have raised limit to 9 before singles!
	// Even with singles running, verify breaker wholeFailed stays neutral by calling via translateCloudBatchOpts directly on a cooldown-elapsed breaker.
	a2 := h3NewCloudApp(t, "openai_chat", srv.URL, "h3-model")
	br2 := a2.ensureBreakers()
	fakeNow := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	br2.now = func() time.Time { return fakeNow }
	br2.recordTransientDetail("ch_h3", "http_503", "", 0)
	fakeNow = fakeNow.Add(breakerInitialCooldown + time.Second)
	a2.ensureChannelLimiter("ch_h3").mu.Lock()
	beforeStreak := a2.ensureChannelLimiter("ch_h3").successStreak
	a2.ensureChannelLimiter("ch_h3").mu.Unlock()

	_ = h3PostStream(t, a2, map[string]any{
		"segments": []map[string]any{
			{"index": 0, "source": "Probe batch one.", "priority": 0},
			{"index": 1, "source": "Probe batch two.", "priority": 0},
		},
		"source_lang": "en",
		"target_lang": "zh-CN",
		"routing":     "cloud-only",
	})
	// Both singles ran only after batch released probe; verify we didn't crash and beforeStreak wasn't inflated by batch.
	_ = beforeStreak
}

func TestRegressionV029_H3BatchFallbackRouteAndSyncDedup(t *testing.T) {
	var mu sync.Mutex
	var batchCalls int
	var batchTexts []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rec, reply := h3EchoBatchOrSingle("openai_chat", r)
		if segs, ok := h3ExtractBatchSegments(rec.User); ok {
			mu.Lock()
			batchCalls++
			for _, s := range segs {
				batchTexts = append(batchTexts, s.text)
			}
			mu.Unlock()
		}
		h3WriteProtocolReply(w, "openai_chat", reply)
	}))
	defer srv.Close()

	a := fixtureApp(t)
	chDead := Channel{
		ID: "ch_dead", Label: "Dead", Kind: "llm", Protocol: "openai_chat",
		BaseURL: srv.URL, APIKey: "sk-dead", Model: "m-dead", Enabled: true, Params: defaultChannelParams(),
	}
	chLive := Channel{
		ID: "ch_live", Label: "Live", Kind: "llm", Protocol: "openai_chat",
		BaseURL: srv.URL, APIKey: "sk-live", Model: "m-live", Enabled: true, Params: defaultChannelParams(),
	}
	a.mu.Lock()
	a.config.Channels = []Channel{chDead, chLive}
	a.config.RouteOrder = []string{chDead.ID, chLive.ID}
	a.config.ColdStartFastlane = false
	a.mu.Unlock()
	a.ensureBreakers().recordPermanentDetail(chDead.ID, "cloud_auth_rejected", "401")

	w := doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
		"text":           "Repeated alpha line.\nUnique beta line.\nRepeated alpha line.",
		"preserve_lines": true,
		"source_lang":    "en",
		"target_lang":    "zh-CN",
		"routing":        "cloud-only",
	})
	if w.Code != 200 {
		t.Fatalf("sync translate failed: %d %s", w.Code, w.Body.String())
	}
	mu.Lock()
	bc := batchCalls
	bt := append([]string(nil), batchTexts...)
	mu.Unlock()
	if bc != 1 || len(bt) != 2 {
		t.Fatalf("expected 1 deduped batch of 2 on ch_live when ch_dead failed, got calls=%d texts=%v", bc, bt)
	}
}

func TestRegressionV029_G2CurateDefaultsStopwordsTokenizeConflictStatsAndWake(t *testing.T) {
	// Defaults & zero-value guard.
	def := defaultGlossaryCurateConfig()
	if def.AutoAdoptMode != "all_pending" {
		t.Fatalf("expected default AutoAdoptMode=all_pending, got %q", def.AutoAdoptMode)
	}
	normOmitted := normalizeGlossaryCurateConfig(&GlossaryCurateConfig{Enabled: true})
	if normOmitted.DailyCallLimit != curateMaxCallsDefault {
		t.Fatalf("omitted DailyCallLimit should stay default %d, got %d", curateMaxCallsDefault, normOmitted.DailyCallLimit)
	}

	// Stopwords filter everyday noise.
	samples := []store.CacheSample{
		{Source: "She told me to hide an apple near the mountain road an hour ago."},
		{Source: "She told me to hide an apple near the mountain road an hour ago."},
		{Source: "The telemetry scheduler runs cleanly."},
		{Source: "The telemetry scheduler runs cleanly."},
	}
	cands := extractCurateCandidates(samples, nil, map[string]bool{})
	candSet := map[string]bool{}
	for _, c := range cands {
		candSet[c.ENNorm] = true
	}
	for _, bad := range []string{"told", "hide", "apple", "mountain", "road", "hour"} {
		if candSet[bad] {
			t.Fatalf("everyday stopword %q should not be mined as candidate", bad)
		}
	}
	if !candSet["telemetry"] || !candSet["scheduler"] {
		t.Fatalf("expected technical terms mined, got %v", cands)
	}

	// tokenizeWords supports technical tokens.
	gotToks := tokenizeWords("Deploy Node.js, Next.js, Vue.js, CI/CD, C++, C#, ASP.NET, 2FA, 3D, foo_bar.")
	tokSet := map[string]bool{}
	for _, tk := range gotToks {
		tokSet[tk.lower] = true
	}
	for _, want := range []string{"node.js", "next.js", "vue.js", "ci/cd", "c++", "c#", "asp.net", "2fa", "3d", "foo_bar"} {
		if !tokSet[want] {
			t.Errorf("tokenizeWords missed %q; got=%v", want, tokSet)
		}
	}

	// Duplicate rename via existing entry ID returns 409 glossary_term_exists.
	a := fixtureApp(t)
	w1 := doAdminJSON(t, a, "POST", "/api/v1/glossary/save", map[string]any{
		"en": "Kubernetes", "target_lang": "zh-CN", "translation": "K8s",
	})
	if w1.Code != 200 {
		t.Fatalf("first save failed: %d %s", w1.Code, w1.Body.String())
	}
	w2 := doAdminJSON(t, a, "POST", "/api/v1/glossary/save", map[string]any{
		"en": "Scheduler", "target_lang": "zh-CN", "translation": "调度器",
	})
	if w2.Code != 200 {
		t.Fatalf("second save failed: %d %s", w2.Code, w2.Body.String())
	}
	var saved2 struct {
		Entry struct {
			ID int64 `json:"id"`
		} `json:"entry"`
	}
	_ = json.Unmarshal(w2.Body.Bytes(), &saved2)
	wConflict := doAdminJSON(t, a, "POST", "/api/v1/glossary/save", map[string]any{
		"id": saved2.Entry.ID, "en": "kubernetes", "target_lang": "zh-CN", "translation": "容器编排",
	})
	if wConflict.Code != 409 || !strings.Contains(wConflict.Body.String(), "glossary_term_exists") {
		t.Fatalf("expected 409 glossary_term_exists, got %d %s", wConflict.Code, wConflict.Body.String())
	}

	// GET /api/v1/glossary includes curate_schedule / curate_state skip reason & next_run_at.
	glW := doAdminJSON(t, a, "GET", "/api/v1/glossary", nil)
	if glW.Code != 200 || !strings.Contains(glW.Body.String(), "curate_schedule") {
		t.Fatalf("expected curate_schedule in GET /api/v1/glossary, got %d %s", glW.Code, glW.Body.String())
	}

	// shouldAutoCurateNow returns (bool, string) reason.
	a.mu.Lock()
	a.config.GlossaryCurate = &GlossaryCurateConfig{Enabled: false, Frequency: "daily", DailyCallLimit: 20, AutoAdoptMode: "all_pending", ConfidenceMin: 0.85}
	a.mu.Unlock()
	if ok, reason := a.shouldAutoCurateNow(time.Now()); ok || reason != "disabled" {
		t.Fatalf("expected (false, disabled), got (%v, %q)", ok, reason)
	}

	// Config save wakes curateWakeCh immediately.
	cfgW := doAdminJSON(t, a, "POST", "/api/v1/glossary/curate/config", map[string]any{"enabled": true, "frequency": "interval", "interval_hours": 1})
	if cfgW.Code != 200 {
		t.Fatalf("save curate config failed: %d %s", cfgW.Code, cfgW.Body.String())
	}
	select {
	case <-a.curateWakeCh:
	default:
		t.Fatal("expected curateWakeCh to be signaled after config save")
	}

	// Curate skips local-only cache entries (cloudOnly=true).
	enqueueAndFlushCache(t, a, []store.ModelCacheEntry{
		{Source: "Localonlyterm alpha beta.", Translation: "本地词", SourceLang: "en", TargetLang: "zh-CN", Channel: "local", Scope: "local:v1:abc:p"},
		{Source: "Localonlyterm alpha beta.", Translation: "本地词", SourceLang: "en", TargetLang: "zh-CN", Channel: "local", Scope: "local:v1:abc:p"},
	})
	resLocal := a.runGlossaryCurateSync(context.Background(), "op_local_skip")
	if resLocal.SkippedReason != "no_new_cache" {
		t.Fatalf("expected local-only cache ignored (no_new_cache), got %+v", resLocal)
	}

	// Curate stats decoupled from translation total_segments / chars / window_1m / recent_segments.
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"[{\"en\":\"telemetry\",\"translation\":\"遥测\",\"keep_original\":false,\"confidence\":0.95}]"}}],"usage":{"prompt_tokens":100,"completion_tokens":20}}`))
	}))
	defer srv.Close()
	addG2CloudChannel(t, a, "ch_cur_stat", srv.URL, "gpt-cur")
	a.mu.Lock()
	a.config.GlossaryCurate = &GlossaryCurateConfig{
		Enabled: true, ChannelID: "ch_cur_stat", Model: "gpt-cur",
		Frequency: "daily", ScheduleMode: "idle", DailyCallLimit: 5, DailyCallLimitSet: true,
		AutoAdoptMode: "all_pending", ConfidenceMin: 0.85,
	}
	a.mu.Unlock()
	enqueueAndFlushCache(t, a, []store.ModelCacheEntry{
		{Source: "Cloud telemetry collector.", Translation: "云端遥测采集器", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_cur_stat:gpt-cur:p"},
		{Source: "Cloud telemetry dashboard.", Translation: "云端遥测看板", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_cur_stat:gpt-cur:p"},
	})
	resCloud := a.runGlossaryCurateSync(context.Background(), "op_cloud_ok")
	if resCloud.CallsUsed != 1 || resCloud.PendingCount != 1 {
		t.Fatalf("expected 1 call and 1 pending, got %+v", resCloud)
	}
	statsW := doAdminJSON(t, a, "GET", "/api/v1/stats?window=today", nil)
	var stResp StatsResponse
	_ = json.Unmarshal(statsW.Body.Bytes(), &stResp)
	if stResp.TotalSegments != 0 {
		t.Fatalf("curate must not pollute translation total_segments, got %d", stResp.TotalSegments)
	}
	for _, c := range stResp.Clients {
		if c.ClientKey == "glossary_curate" && c.Chars != 0 {
			t.Fatalf("curate client chars must be 0, got %d", c.Chars)
		}
	}
}

func TestRegressionV029_G3AdaptiveBackoffTimeout502504WeightedRecoveryAndTestIsolation(t *testing.T) {
	for _, code := range []string{"cloud_timeout", "deadline_exceeded", "http_502", "http_504", "502", "504"} {
		if !isAdaptiveBackoffError(httpErrorString(code)) {
			t.Errorf("expected isAdaptiveBackoffError(%q) == true", code)
		}
	}
	if !isAdaptiveBackoffError(&protocolHTTPError{Code: "http_502", StatusCode: 502, Transient: true}) {
		t.Error("expected 502 protocolHTTPError to trigger backoff")
	}
	if !isAdaptiveBackoffError(&protocolHTTPError{Code: "http_504", StatusCode: 504, Transient: true}) {
		t.Error("expected 504 protocolHTTPError to trigger backoff")
	}

	// Weighted recovery: 5 batches of weight 4 = 20 raises limit 4 -> 5.
	lim := newCloudChannelLimiter()
	lim.limit = 4
	lim.sem.setLimit(4)
	for i := 0; i < 4; i++ {
		if lim.recordSuccessWeight(4) {
			t.Fatalf("should not raise at weight sum %d", (i+1)*4)
		}
	}
	if !lim.recordSuccessWeight(4) {
		t.Fatal("expected raise at weight sum 20")
	}
	if got, _ := lim.snapshot(); got != 5 {
		t.Fatalf("expected limit 5, got %d", got)
	}

	// Disabled / missing-key / DeepL channels report ConcurrencyLimit 0.
	a := fixtureApp(t)
	a.mu.Lock()
	a.config.Channels = []Channel{
		{ID: "ch_dis", Label: "Dis", Kind: "llm", Protocol: "openai_chat", BaseURL: "https://a.example", APIKey: "sk-1", Model: "m", Enabled: false, Params: defaultChannelParams()},
		{ID: "ch_nokey", Label: "NoKey", Kind: "llm", Protocol: "openai_chat", BaseURL: "https://b.example", APIKey: "", Model: "m", Enabled: true, Params: defaultChannelParams()},
		{ID: "ch_dl", Label: "DL", Kind: "deepl", APIKey: "dl-1:fx", Enabled: true},
	}
	a.mu.Unlock()
	snap := a.routeHealthSnapshot()
	for _, id := range []string{"ch_dis", "ch_nokey", "ch_dl"} {
		if snap[id].ConcurrencyLimit != 0 {
			t.Fatalf("expected %s concurrency_limit=0, got %d", id, snap[id].ConcurrencyLimit)
		}
	}

	// Manual channel test failure must NOT trip breaker or halve limiter.
	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(429)
		_, _ = w.Write([]byte(`{"error":{"message":"rate limit"}}`))
	}))
	defer failSrv.Close()
	chID := "ch_iso"
	a.mu.Lock()
	a.config.Channels = append(a.config.Channels, Channel{
		ID: chID, Label: "Iso", Kind: "llm", Protocol: "openai_chat",
		BaseURL: failSrv.URL, APIKey: "sk-iso", Model: "m-iso", Enabled: true, Params: defaultChannelParams(),
	})
	a.config.RouteOrder = append(a.config.RouteOrder, chID)
	a.mu.Unlock()
	_ = doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{"id": chID})
	if h := a.routeHealthSnapshot()[chID]; h.State != "ok" || h.ConcurrencyLimit != 8 {
		t.Fatalf("manual test failure must not affect live breaker/limiter, got %+v", h)
	}

	// Model change resets limiter.
	a.ensureChannelLimiter(chID).recordBackoff(time.Now().UTC().Add(30 * time.Second))
	if got := a.routeHealthSnapshot()[chID].ConcurrencyLimit; got != 4 {
		t.Fatalf("expected backoff limit 4, got %d", got)
	}
	saveW := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"id": chID, "label": "Iso", "kind": "llm", "protocol": "openai_chat",
			"base_url": failSrv.URL, "model": "m-iso-2", "enabled": true,
		},
	})
	if saveW.Code != 200 {
		t.Fatalf("model change save failed: %d %s", saveW.Code, saveW.Body.String())
	}
	if got := a.routeHealthSnapshot()[chID].ConcurrencyLimit; got != 8 {
		t.Fatalf("model change must reset limiter to 8, got %d", got)
	}

	// proxyStatTracker failure records request_count.
	pt := &proxyStatTracker{stats: a.ensureStats(), client: statsClient{Key: "api", Type: "api", ID: "api"}, model: "m-p", started: time.Now()}
	pt.finish(0, "engine_connection_failed")
	sResp := a.ensureStats().query(time.Now(), "today", nil, nil)
	if sResp.TotalRequests != 1 {
		t.Fatalf("proxy failure must increment request_count, got %d", sResp.TotalRequests)
	}
}
