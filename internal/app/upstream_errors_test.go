package app

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

func decodeJSONMap(t *testing.T, r *http.Request) map[string]any {
	t.Helper()
	var body map[string]any
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		t.Fatalf("decode request body: %v", err)
	}
	return body
}

func saveChannelAndGetID(t *testing.T, a *App, ch map[string]any) string {
	t.Helper()
	rec := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{"channel": ch})
	if rec.Code != 200 {
		t.Fatalf("channels/save failed: %d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Channel struct {
			ID string `json:"id"`
		} `json:"channel"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || out.Channel.ID == "" {
		t.Fatalf("parse save response failed: %s", rec.Body.String())
	}
	return out.Channel.ID
}

func modelAdaptationsFromView(t *testing.T, a *App, chID, modelID string) []string {
	t.Helper()
	rec := doAdminJSON(t, a, "GET", "/api/v1/channels", nil)
	if rec.Code != 200 {
		t.Fatalf("GET /api/v1/channels failed: %d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Channels []struct {
			ID     string `json:"id"`
			Models *struct {
				Items []struct {
					ID          string   `json:"id"`
					Adaptations []string `json:"adaptations"`
				} `json:"items"`
			} `json:"models"`
		} `json:"channels"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	for _, ch := range out.Channels {
		if ch.ID != chID || ch.Models == nil {
			continue
		}
		for _, it := range ch.Models.Items {
			if it.ID == modelID {
				return it.Adaptations
			}
		}
	}
	return nil
}

func TestUpstreamTempDefaultOmittedAndLegacyMigration(t *testing.T) {
	var mu sync.Mutex
	seenPayloads := map[string]map[string]any{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := decodeJSONMap(t, r)
		mu.Lock()
		seenPayloads[r.URL.Path] = body
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/v1/chat/completions":
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"你好"}}]}`))
		case r.URL.Path == "/v1/responses":
			_, _ = w.Write([]byte(`{"output":[{"content":[{"type":"output_text","text":"你好"}]}]}`))
		case r.URL.Path == "/v1/messages":
			_, _ = w.Write([]byte(`{"content":[{"type":"text","text":"你好"}]}`))
		case strings.HasSuffix(r.URL.Path, ":generateContent"):
			_, _ = w.Write([]byte(`{"candidates":[{"content":{"parts":[{"text":"你好"}]}}]}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	// Default params must omit temperature across all 4 protocols.
	for _, tc := range []struct {
		proto string
		model string
		path  string
	}{
		{"openai_chat", "gpt-4o-mini", "/v1/chat/completions"},
		{"openai_responses", "gpt-4o-mini", "/v1/responses"},
		{"anthropic", "claude-haiku-5-5", "/v1/messages"},
		{"gemini", "gemini-2.5-flash", "/v1beta/models/gemini-2.5-flash:generateContent"},
	} {
		if _, err := callLLMProtocolOnce(context.Background(), tc.proto, srv.URL, "sk-1", tc.model, "Hello", "zh-CN", "", defaultChannelParams()); err != nil {
			t.Fatalf("%s failed: %v", tc.proto, err)
		}
		mu.Lock()
		p := seenPayloads[tc.path]
		mu.Unlock()
		if tc.proto == "gemini" {
			gc, _ := p["generationConfig"].(map[string]any)
			if _, has := gc["temperature"]; has {
				t.Fatalf("gemini default request must omit temperature, got %v", gc)
			}
		} else {
			if _, has := p["temperature"]; has {
				t.Fatalf("%s default request must omit temperature, got %v", tc.proto, p)
			}
		}
	}

	// Legacy migration: temperature=0 without temperature_set -> do not send;
	// temperature=0.6 without temperature_set -> migrate to temperature_set=true and send 0.6.
	dir := t.TempDir()
	rawState := `{
		"config": {
			"token": "tok-mig",
			"channels": [
				{
					"id": "ch_zero", "label": "Zero", "kind": "llm", "protocol": "openai_chat",
					"base_url": "` + srv.URL + `", "api_key": "sk-z", "model": "m1", "enabled": true,
					"params": {"temperature": 0, "max_tokens": 0, "disable_thinking": true}
				},
				{
					"id": "ch_nonzero", "label": "NonZero", "kind": "llm", "protocol": "openai_chat",
					"base_url": "` + srv.URL + `", "api_key": "sk-n", "model": "m2", "enabled": true,
					"params": {"temperature": 0.6, "max_tokens": 0, "disable_thinking": true}
				}
			],
			"route_order": ["ch_zero", "ch_nonzero"]
		}
	}`
	if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte(rawState), 0600); err != nil {
		t.Fatal(err)
	}
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	// ch_zero must NOT send temperature.
	if _, _, err := a.translateViaChannel(context.Background(), a.config.Channels[0], "m1", "Hello", "zh-CN", ""); err != nil {
		t.Fatalf("ch_zero failed: %v", err)
	}
	mu.Lock()
	p0 := seenPayloads["/v1/chat/completions"]
	mu.Unlock()
	if _, has := p0["temperature"]; has {
		t.Fatalf("migrated temperature=0 without temperature_set must omit temperature, got %v", p0)
	}

	// ch_nonzero MUST send temperature=0.6.
	if _, _, err := a.translateViaChannel(context.Background(), a.config.Channels[1], "m2", "Hello", "zh-CN", ""); err != nil {
		t.Fatalf("ch_nonzero failed: %v", err)
	}
	mu.Lock()
	p1 := seenPayloads["/v1/chat/completions"]
	mu.Unlock()
	if got, has := p1["temperature"]; !has || got != 0.6 {
		t.Fatalf("migrated temperature=0.6 without temperature_set must send 0.6, got %v", p1)
	}

	// Explicit temperature_set=true with temperature=0 MUST send temperature=0.
	chID := saveChannelAndGetID(t, a, map[string]any{
		"label": "ExplicitZero", "kind": "llm", "protocol": "anthropic",
		"base_url": srv.URL, "api_key": "sk-ez", "model": "claude-old",
		"params": map[string]any{"temperature": 0, "temperature_set": true, "max_tokens": 0, "disable_thinking": true},
	})
	testRec := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{"id": chID})
	if testRec.Code != 200 || !strings.Contains(testRec.Body.String(), `"ok":true`) {
		t.Fatalf("explicit zero test failed: %d %s", testRec.Code, testRec.Body.String())
	}
	mu.Lock()
	p2 := seenPayloads["/v1/messages"]
	mu.Unlock()
	if got, has := p2["temperature"]; !has || got != float64(0) {
		t.Fatalf("explicit temperature_set=true with 0 must send temperature:0, got %v", p2)
	}
}

func TestUpstreamClaudeRejectsTemperatureAdaptsAndPersists(t *testing.T) {
	var hits atomic.Int32
	var mu sync.Mutex
	var tempPresent []bool
	var otherProtoHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/messages" {
			otherProtoHits.Add(1)
			w.WriteHeader(404)
			return
		}
		hits.Add(1)
		body := decodeJSONMap(t, r)
		_, hasTemp := body["temperature"]
		mu.Lock()
		tempPresent = append(tempPresent, hasTemp)
		mu.Unlock()
		if hasTemp {
			w.WriteHeader(400)
			_, _ = w.Write([]byte(`{"error":{"message":"claude-haiku-5-5 does not support non-default temperature","type":"invalid_request_error"},"type":"error"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"content":[{"type":"text","text":"你好，世界。"}]}`))
	}))
	defer srv.Close()

	a, statePath := newDraftApp(t)

	// 1. Draft probe returns adaptations without modifying state.json.
	beforeDraft := readState(t, statePath)
	draftRec := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{
		"kind": "llm", "protocol": "auto", "base_url": srv.URL, "api_key": "sk-claude", "model": "claude-haiku-5-5",
		"params": map[string]any{"temperature": 0.5, "temperature_set": true, "max_tokens": 0, "disable_thinking": true},
	})
	if draftRec.Code != 200 || !strings.Contains(draftRec.Body.String(), `"ok":true`) || !strings.Contains(draftRec.Body.String(), `"omit_temperature"`) {
		t.Fatalf("draft probe should succeed with omit_temperature adaptation, got %d %s", draftRec.Code, draftRec.Body.String())
	}
	if !bytes.Equal(beforeDraft, readState(t, statePath)) {
		t.Fatal("draft probe must not persist to state.json")
	}
	if otherProtoHits.Load() != 0 {
		t.Fatalf("temperature 400 must not trigger protocol fallback, got %d other-protocol hits", otherProtoHits.Load())
	}

	// 2. Saved channel test learns and persists omit_temperature.
	chID := saveChannelAndGetID(t, a, map[string]any{
		"label": "ClaudeRelay", "kind": "llm", "protocol": "auto",
		"base_url": srv.URL, "api_key": "sk-claude", "model": "claude-haiku-5-5",
		"params": map[string]any{"temperature": 0.5, "temperature_set": true, "max_tokens": 0, "disable_thinking": true},
	})
	hits.Store(0)
	mu.Lock()
	tempPresent = nil
	mu.Unlock()

	testRec := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{"id": chID})
	if testRec.Code != 200 || !strings.Contains(testRec.Body.String(), `"ok":true`) {
		t.Fatalf("channel test failed: %d %s", testRec.Code, testRec.Body.String())
	}
	if hits.Load() != 2 || otherProtoHits.Load() != 0 {
		t.Fatalf("expected 2 anthropic hits (reject then adapted retry) and 0 fallback hits, got %d / %d", hits.Load(), otherProtoHits.Load())
	}
	ad := modelAdaptationsFromView(t, a, chID, "claude-haiku-5-5")
	if len(ad) != 1 || ad[0] != "omit_temperature" {
		t.Fatalf("expected persisted adaptations [omit_temperature], got %v", ad)
	}
	if !strings.Contains(string(readState(t, statePath)), `"omit_temperature"`) {
		t.Fatalf("state.json missing omit_temperature:\n%s", string(readState(t, statePath)))
	}

	// 3. Subsequent formal translation omits temperature on the very first request.
	hits.Store(0)
	mu.Lock()
	tempPresent = nil
	mu.Unlock()
	trRec := doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
		"text": "Good morning", "target_lang": "zh-CN", "routing": "cloud-only",
	})
	if trRec.Code != 200 {
		t.Fatalf("translate failed: %d %s", trRec.Code, trRec.Body.String())
	}
	mu.Lock()
	gotTempPresent := append([]bool(nil), tempPresent...)
	mu.Unlock()
	if len(gotTempPresent) != 1 || gotTempPresent[0] {
		t.Fatalf("subsequent request must omit temperature on first try, got tempPresent=%v", gotTempPresent)
	}

	// 4. mergeChannelModels preserves existing adaptations.
	merged := mergeChannelModels(a.config.Channels[0].Models, []ChannelModelItem{{ID: "claude-haiku-5-5", Label: "Haiku"}}, "2026-12-24T00:00:00Z")
	mergedJSON, _ := json.Marshal(merged)
	if !strings.Contains(string(mergedJSON), `"omit_temperature"`) {
		t.Fatalf("mergeChannelModels must preserve adaptations, got %s", string(mergedJSON))
	}

	// 5. Formal translation path also learns and persists adaptations directly.
	chID2 := saveChannelAndGetID(t, a, map[string]any{
		"label": "ClaudeRelay2", "kind": "llm", "protocol": "anthropic",
		"base_url": srv.URL, "api_key": "sk-claude-2", "model": "claude-haiku-5-5",
		"params": map[string]any{"temperature": 0.7, "temperature_set": true, "max_tokens": 0, "disable_thinking": true},
	})
	_ = doAdminJSON(t, a, "POST", "/api/v1/channels/order", map[string]any{"route_order": []string{chID2}})
	trRec2 := doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
		"text": "Good evening", "target_lang": "zh-CN", "routing": "cloud-only",
	})
	if trRec2.Code != 200 {
		t.Fatalf("formal translate adaptation failed: %d %s", trRec2.Code, trRec2.Body.String())
	}
	ad2 := modelAdaptationsFromView(t, a, chID2, "claude-haiku-5-5")
	if len(ad2) != 1 || ad2[0] != "omit_temperature" {
		t.Fatalf("formal translation must persist omit_temperature, got %v", ad2)
	}
}

func TestUpstreamOpenAIMaxCompletionTokensAdaptation(t *testing.T) {
	var mu sync.Mutex
	var payloads []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := decodeJSONMap(t, r)
		mu.Lock()
		payloads = append(payloads, body)
		mu.Unlock()
		if _, has := body["max_tokens"]; has {
			w.WriteHeader(400)
			_, _ = w.Write([]byte(`{"error":{"message":"Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.","type":"invalid_request_error","param":"max_tokens","code":"unsupported_parameter"}}`))
			return
		}
		if _, has := body["max_completion_tokens"]; !has {
			w.WriteHeader(400)
			_, _ = w.Write([]byte(`{"error":{"message":"missing max_completion_tokens"}}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"你好"}}]}`))
	}))
	defer srv.Close()

	a, _ := newDraftApp(t)
	chID := saveChannelAndGetID(t, a, map[string]any{
		"label": "O3", "kind": "llm", "protocol": "auto",
		"base_url": srv.URL, "api_key": "sk-o3", "model": "o3-mini",
	})
	rec := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{"id": chID})
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("expected adapted retry to succeed, got %d %s", rec.Code, rec.Body.String())
	}
	ad := modelAdaptationsFromView(t, a, chID, "o3-mini")
	if len(ad) != 1 || ad[0] != "max_completion_tokens" {
		t.Fatalf("expected persisted [max_completion_tokens], got %v", ad)
	}
	mu.Lock()
	count := len(payloads)
	last := payloads[len(payloads)-1]
	mu.Unlock()
	if count != 2 || last["max_tokens"] != nil || last["max_completion_tokens"] == nil {
		t.Fatalf("expected 2 requests with retry switching to max_completion_tokens, got count=%d last=%v", count, last)
	}
}

func TestUpstreamGeminiThinkingBudgetDeprecatedAdapts(t *testing.T) {
	t.Run("switches_to_thinking_level", func(t *testing.T) {
		var mu sync.Mutex
		var configs []map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body := decodeJSONMap(t, r)
			gc, _ := body["generationConfig"].(map[string]any)
			tc, _ := gc["thinkingConfig"].(map[string]any)
			mu.Lock()
			configs = append(configs, tc)
			mu.Unlock()
			if tc != nil {
				if _, hasBudget := tc["thinkingBudget"]; hasBudget {
					w.WriteHeader(400)
					_, _ = w.Write([]byte(`{"error":{"code":400,"message":"thinkingBudget is deprecated, use thinkingLevel instead","status":"INVALID_ARGUMENT"}}`))
					return
				}
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"candidates":[{"content":{"parts":[{"text":"你好"}]}}]}`))
		}))
		defer srv.Close()

		a, _ := newDraftApp(t)
		chID := saveChannelAndGetID(t, a, map[string]any{
			"label": "Gem", "kind": "llm", "protocol": "gemini",
			"base_url": srv.URL, "api_key": "sk-gem", "model": "gemini-3-flash",
		})
		rec := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{"id": chID})
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"ok":true`) {
			t.Fatalf("expected thinkingLevel retry to succeed, got %d %s", rec.Code, rec.Body.String())
		}
		mu.Lock()
		lastCfg := configs[len(configs)-1]
		mu.Unlock()
		if lastCfg == nil || lastCfg["thinkingLevel"] != "LOW" {
			t.Fatalf("expected thinkingLevel LOW on retry, got %v", lastCfg)
		}
		ad := modelAdaptationsFromView(t, a, chID, "gemini-3-flash")
		if len(ad) != 1 || ad[0] != "thinking_level" {
			t.Fatalf("expected persisted [thinking_level], got %v", ad)
		}
	})

	t.Run("falls_back_to_omit_thinking_within_two_rounds", func(t *testing.T) {
		var hits atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			body := decodeJSONMap(t, r)
			gc, _ := body["generationConfig"].(map[string]any)
			tc, _ := gc["thinkingConfig"].(map[string]any)
			if tc != nil {
				if _, hasBudget := tc["thinkingBudget"]; hasBudget {
					w.WriteHeader(400)
					_, _ = w.Write([]byte(`{"error":{"code":400,"message":"thinkingBudget is deprecated, please use thinkingLevel"}}`))
					return
				}
				if _, hasLevel := tc["thinkingLevel"]; hasLevel {
					w.WriteHeader(400)
					_, _ = w.Write([]byte(`{"error":{"code":400,"message":"thinkingLevel is not supported"}}`))
					return
				}
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"candidates":[{"content":{"parts":[{"text":"你好"}]}}]}`))
		}))
		defer srv.Close()

		a, _ := newDraftApp(t)
		chID := saveChannelAndGetID(t, a, map[string]any{
			"label": "Gem2", "kind": "llm", "protocol": "gemini",
			"base_url": srv.URL, "api_key": "sk-gem2", "model": "gemini-4-flash",
		})
		rec := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{"id": chID})
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"ok":true`) {
			t.Fatalf("expected omit_thinking fallback to succeed, got %d %s", rec.Code, rec.Body.String())
		}
		if hits.Load() != 3 {
			t.Fatalf("expected initial + 2 adaptation rounds = 3 hits, got %d", hits.Load())
		}
		ad := modelAdaptationsFromView(t, a, chID, "gemini-4-flash")
		if len(ad) != 1 || ad[0] != "omit_thinking" {
			t.Fatalf("expected persisted [omit_thinking], got %v", ad)
		}
	})
}

func TestUpstreamParamAdaptationStillFails(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(400)
		_, _ = w.Write([]byte(`{"error":{"message":"temperature is deprecated for this model.","type":"invalid_request_error"}}`))
	}))
	defer srv.Close()

	a, _ := newDraftApp(t)
	chID := saveChannelAndGetID(t, a, map[string]any{
		"label": "Stubborn", "kind": "llm", "protocol": "auto",
		"base_url": srv.URL, "api_key": "sk-stubborn", "model": "claude-sonnet-5",
		"params": map[string]any{"temperature": 0.3, "temperature_set": true, "max_tokens": 0, "disable_thinking": true},
	})
	rec := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{"id": chID})
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"cloud_param_unsupported"`) {
		t.Fatalf("expected cloud_param_unsupported, got %d %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), `{"error"`) {
		t.Fatalf("detail must not contain raw JSON, got %s", rec.Body.String())
	}
	if hits.Load() > 3 {
		t.Fatalf("must cap adaptation retries and not fallback protocol, got %d hits", hits.Load())
	}
	// ADR 0022: manual channel test does not mutate online breaker; real translation marks permanent failure.
	_ = doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{"text": "Hello world", "target_lang": "zh-CN", "routing": "cloud-only"})
	health := a.routeHealthSnapshot()[chID]
	if health.State != "failed" || health.LastError != "cloud_param_unsupported" {
		t.Fatalf("cloud_param_unsupported must be permanent failed (no cooldown), got %+v", health)
	}
	if ad := modelAdaptationsFromView(t, a, chID, "claude-sonnet-5"); len(ad) != 0 {
		t.Fatalf("failed adaptation must not be persisted, got %v", ad)
	}
}

func TestUpstream502ForbiddenPermanentNoCooldown(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(502)
		_, _ = w.Write([]byte(`{"error":{"message":"Upstream access forbidden, please contact administrator","type":"upstream_error"},"type":"error"}`))
	}))
	defer srv.Close()

	a, _ := newDraftApp(t)
	chID := saveChannelAndGetID(t, a, map[string]any{
		"label": "Relay502", "kind": "llm", "protocol": "anthropic",
		"base_url": srv.URL, "api_key": "sk-relay", "model": "claude-sonnet-5",
	})
	rec := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{"id": chID})
	var out struct {
		OK     bool   `json:"ok"`
		Error  string `json:"error"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.OK || out.Error != "cloud_upstream_forbidden" {
		t.Fatalf("expected cloud_upstream_forbidden, got %s", rec.Body.String())
	}
	wantDetail := "Upstream access forbidden, please contact administrator"
	if out.Detail != wantDetail {
		t.Fatalf("detail mismatch: got %q, want %q", out.Detail, wantDetail)
	}
	// ADR 0022: manual channel test does not mutate online breaker; real translation marks permanent failure.
	_ = doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{"text": "Hello world", "target_lang": "zh-CN", "routing": "cloud-only"})
	health := a.routeHealthSnapshot()[chID]
	if health.State != "failed" || health.Until != nil || health.LastError != "cloud_upstream_forbidden" || health.LastErrorDetail != wantDetail {
		t.Fatalf("502 upstream forbidden must be permanent failed without cooldown, got %+v", health)
	}
}

func TestUpstream403ModelPermissionNoFallbackAnd401ADR0012Kept(t *testing.T) {
	var hits atomic.Int32
	srv403 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(403)
		_, _ = w.Write([]byte(`{"error":{"message":"You are not allowed to use this model due to permission","type":"permission_error"}}`))
	}))
	defer srv403.Close()

	a, _ := newDraftApp(t)
	chID := saveChannelAndGetID(t, a, map[string]any{
		"label": "Perm403", "kind": "llm", "protocol": "auto",
		"base_url": srv403.URL, "api_key": "sk-perm", "model": "claude-sonnet-5",
	})
	rec := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{"id": chID})
	if !strings.Contains(rec.Body.String(), `"cloud_upstream_forbidden"`) {
		t.Fatalf("expected cloud_upstream_forbidden, got %s", rec.Body.String())
	}
	if hits.Load() != 1 {
		t.Fatalf("403 model permission must not fallback across protocols, got %d hits", hits.Load())
	}

	// ADR 0012 preserved: auto mode encountering 401 "invalid api key" continues probing remaining protocols.
	srv401 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/messages" {
			w.WriteHeader(401)
			_, _ = w.Write([]byte(`{"error":{"message":"invalid api key"}}`))
			return
		}
		if r.URL.Path == "/v1/chat/completions" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"回退成功"}}]}`))
			return
		}
		w.WriteHeader(404)
	}))
	defer srv401.Close()
	chID2 := saveChannelAndGetID(t, a, map[string]any{
		"label": "ADR0012", "kind": "llm", "protocol": "auto",
		"base_url": srv401.URL, "api_key": "sk-good-openai", "model": "claude-sonnet-5",
	})
	rec2 := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{"id": chID2})
	if rec2.Code != 200 || !strings.Contains(rec2.Body.String(), `"ok":true`) || !strings.Contains(rec2.Body.String(), `"openai_chat"`) {
		t.Fatalf("ADR 0012 auto mode must keep falling back on 401 invalid api key, got %d %s", rec2.Code, rec2.Body.String())
	}
}

func TestUpstreamQuotaExhaustedAndDeepL456(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
	}{
		{"http_402", 402, `{"error":{"message":"Payment required: insufficient balance"}}`},
		{"http_429_insufficient_quota", 429, `{"error":{"message":"You exceeded your current quota","type":"insufficient_quota","code":"insufficient_quota"}}`},
		{"chinese_balance", 403, `{"error":{"message":"余额不足，请充值"}}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			pe := classifyHTTPFailureWithKey(tc.status, "", []byte(tc.body), false, "sk-q")
			if pe.Code != "cloud_quota_exhausted" || !pe.Permanent || pe.Transient {
				t.Fatalf("got %+v, want cloud_quota_exhausted permanent non-transient", pe)
			}
			if !isPermanentRouteError(pe) || isTransientRouteError(pe) {
				t.Fatalf("route error helpers mismatch for %+v", pe)
			}
		})
	}

	// DeepL 456 must be deepl_quota_exceeded and permanent (no cooldown).
	dlSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(456)
		_, _ = w.Write([]byte(`{"message":"Quota exceeded"}`))
	}))
	defer dlSrv.Close()

	a, _ := newDraftApp(t)
	dlID := saveChannelAndGetID(t, a, map[string]any{
		"label": "DeepL", "kind": "deepl", "base_url": dlSrv.URL, "api_key": "dl-key",
	})
	rec := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{"id": dlID})
	if !strings.Contains(rec.Body.String(), `"deepl_quota_exceeded"`) {
		t.Fatalf("expected deepl_quota_exceeded, got %s", rec.Body.String())
	}
	// ADR 0022: manual channel test does not mutate online breaker; real translation marks permanent failure.
	_ = doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{"text": "Hello world", "target_lang": "zh-CN", "routing": "cloud-only"})
	h := a.routeHealthSnapshot()[dlID]
	if h.State != "failed" || h.LastError != "deepl_quota_exceeded" || h.LastErrorDetail != "Quota exceeded" {
		t.Fatalf("DeepL 456 must be permanent failed with extracted detail, got %+v", h)
	}
}

func TestUpstreamHTML502Empty504RetryAfter429(t *testing.T) {
	// HTML 502 with <title>.
	htmlTitle := `<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body><center>nginx</center></body></html>`
	peTitle := classifyHTTPFailureWithKey(502, "", []byte(htmlTitle), false, "")
	if peTitle.Code != "http_502" || !peTitle.Transient || peTitle.Permanent {
		t.Fatalf("generic nginx 502 should stay transient http_502, got %+v", peTitle)
	}
	if peTitle.BodySnippet != "502 Bad Gateway" {
		t.Fatalf("HTML detail should extract title, got %q", peTitle.BodySnippet)
	}

	// HTML without <title> extracts first paragraph text.
	htmlNoTitle := `<html><body><script>var x=1;</script><p>Service temporarily unavailable</p><p>Try later</p></body></html>`
	if got := formatErrorDetail(htmlNoTitle, ""); got != "Service temporarily unavailable" {
		t.Fatalf("HTML without title should extract first text, got %q", got)
	}

	// Empty body 504.
	pe504 := classifyHTTPFailureWithKey(504, "", nil, false, "")
	if pe504.Code != "http_504" || !pe504.Transient || pe504.BodySnippet != "" {
		t.Fatalf("empty 504 unexpected: %+v", pe504)
	}

	// 429 with Retry-After honors server duration (ADR 0010:32).
	pe429 := classifyHTTPFailureWithKey(429, "37", []byte(`{"error":{"message":"rate limit reached"}}`), false, "")
	if pe429.Code != "cloud_rate_limited" || !pe429.Transient || pe429.Permanent {
		t.Fatalf("429 rate limit unexpected: %+v", pe429)
	}
	if pe429.RetryAfter != 37*time.Second || pe429.BodySnippet != "rate limit reached" {
		t.Fatalf("429 Retry-After/detail unexpected: %+v", pe429)
	}
}

func TestUpstreamDetailExtractionAndBadRequestAndPriority(t *testing.T) {
	// Precedence: error.message > message > error(str) > detail > error_description
	cases := []struct {
		raw  string
		want string
	}{
		{`{"error":{"message":"m1"},"message":"m2"}`, "m1"},
		{`{"message":"m2","error":"m3"}`, "m2"},
		{`{"error":"m3","detail":"m4"}`, "m3"},
		{`{"detail":"m4","error_description":"m5"}`, "m4"},
		{`{"error_description":"m5"}`, "m5"},
		{`{"error":{"code":"unknown_err"}}`, ""},
		{"   \n\t  ", ""},
		{`Plain error message`, "Plain error message"},
	}
	for _, tc := range cases {
		if got := formatErrorDetail(tc.raw, ""); got != tc.want {
			t.Fatalf("formatErrorDetail(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}

	// Scrub key even if JSON-escaped + truncate by runes (CJK).
	secret := `sk-abc"def`
	longCJK := strings.Repeat("错", 250)
	got := formatErrorDetail(`{"error":{"message":"bad key sk-abc\"def `+longCJK+`"}}`, secret)
	if strings.Contains(got, secret) || !strings.Contains(got, "[redacted]") {
		t.Fatalf("secret not scrubbed: %q", got)
	}
	if utf8.RuneCountInString(got) != 200 {
		t.Fatalf("detail must truncate at 200 runes, got %d", utf8.RuneCountInString(got))
	}

	// Generic 400 / 422 -> cloud_bad_request (not permanent).
	for _, st := range []int{400, 422} {
		pe := classifyHTTPFailureWithKey(st, "", []byte(`{"error":{"message":"bad json input"}}`), false, "")
		if pe.Code != "cloud_bad_request" || pe.Permanent || pe.Transient {
			t.Fatalf("status %d unexpected: %+v", st, pe)
		}
		if routeErrorPriority(pe) < 50 {
			t.Fatalf("expected priority >= 50 for %s, got %d", pe.Code, routeErrorPriority(pe))
		}
	}

	// routeErrorPriority for all new codes.
	for _, code := range []string{
		"cloud_upstream_forbidden",
		"cloud_quota_exhausted",
		"deepl_quota_exceeded",
		"cloud_param_unsupported",
		"cloud_bad_request",
	} {
		if p := routeErrorPriority(contextError(code)); p != 50 {
			t.Fatalf("routeErrorPriority(%s) = %d, want 50", code, p)
		}
	}
}

type contextError string

func (e contextError) Error() string { return string(e) }
