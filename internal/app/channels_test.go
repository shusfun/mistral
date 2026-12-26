package app

import (
	"bufio"
	"bytes"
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
)

func doAdminJSON(t *testing.T, a *App, method, path string, payload any) *httptest.ResponseRecorder {
	t.Helper()
	var body []byte
	if payload != nil {
		var err error
		body, err = json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
	}
	req := httptest.NewRequest(method, "http://127.0.0.1:19820"+path, bytes.NewReader(body))
	req.Host = "127.0.0.1:19820"
	req.Header.Set("Authorization", "Bearer "+a.token())
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	a.Handler().ServeHTTP(rec, req)
	return rec
}

func TestLegacyConfigMigrationAllRoutingModesAndScopeMapping(t *testing.T) {
	cases := []struct {
		name       string
		routing    string
		svcType    string
		wantFirst  string
		wantLen    int
		wantSecond string // "" or "llm" or "deepl"
	}{
		{"local-first", "local-first", "chat", "local", 3, "llm"},
		{"cloud-only", "cloud-only", "chat", "ch_", 2, "deepl"},
		{"local-only", "local-only", "chat", "local", 1, ""},
		{"deepl-local-first", "local-first", "deepl", "local", 3, "deepl"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			legacy := map[string]any{
				"config": map[string]any{
					"token":              "tok-123",
					"cloud_api_url":      "https://api.example.com/v1/chat/completions",
					"cloud_api_key":      "sk-legacy",
					"cloud_model":        "gpt-4o-mini",
					"cloud_service_type": tc.svcType,
					"deepl_url":          "https://api-free.deepl.com/v2/translate",
					"deepl_key":          "dl-key:fx",
					"translate_routing":  tc.routing,
					"extension_tokens": []map[string]any{{
						"id":           "g1",
						"extension_id": "epficbaecbjclndbkkkdoliihpnbdejm",
						"token":        "ext-tok-1",
						"label":        "Old Ext",
					}},
				},
			}
			raw, _ := json.Marshal(legacy)
			statePath := filepath.Join(dir, "state.json")
			if err := os.WriteFile(statePath, raw, 0600); err != nil {
				t.Fatal(err)
			}
			a, err := New("127.0.0.1:0", dir)
			if err != nil {
				t.Fatal(err)
			}
			defer a.Close()

			if len(a.config.RouteOrder) != tc.wantLen {
				t.Fatalf("route_order want len %d, got %v", tc.wantLen, a.config.RouteOrder)
			}
			if !strings.HasPrefix(a.config.RouteOrder[0], tc.wantFirst) {
				t.Fatalf("route_order[0] want prefix %q, got %v", tc.wantFirst, a.config.RouteOrder)
			}
			if tc.wantSecond != "" {
				secondID := a.config.RouteOrder[1]
				foundKind := ""
				for _, ch := range a.config.Channels {
					if ch.ID == secondID {
						foundKind = ch.Kind
					}
				}
				if foundKind != tc.wantSecond {
					t.Fatalf("expected route_order[1] kind %q, got %q (channels=%+v order=%v)", tc.wantSecond, foundKind, a.config.Channels, a.config.RouteOrder)
				}
			}
			if grants := a.authStore.List("active"); len(grants) != 1 || grants[0].ClientType != clientTypeBrowserExtension {
				t.Fatalf("expected migrated client grant in authStore, got %+v", grants)
			}
			if len(a.pendingScopeMigrations) == 0 {
				t.Fatal("expected legacy scope mappings to be captured")
			}
			// First save must drop legacy keys from state.json.
			savedBytes, err := os.ReadFile(statePath)
			if err != nil {
				t.Fatal(err)
			}
			saved := string(savedBytes)
			for _, oldKey := range []string{"cloud_api_url", "cloud_api_key", "cloud_model", "cloud_service_type", "deepl_url", "deepl_key", "translate_routing", "extension_tokens"} {
				if strings.Contains(saved, `"`+oldKey+`"`) {
					t.Fatalf("legacy field %q was not removed after save:\n%s", oldKey, saved)
				}
			}
		})
	}
}

func TestNormalizeLLMBaseURL(t *testing.T) {
	valid := map[string]string{
		"https://gateway.example.com":                          "https://gateway.example.com",
		"https://gateway.example.com/":                         "https://gateway.example.com",
		"https://gateway.example.com/v1":                       "https://gateway.example.com",
		"https://gateway.example.com/v1/chat/completions":      "https://gateway.example.com",
		"https://gateway.example.com/v1/responses/":            "https://gateway.example.com",
		"https://gateway.example.com/v1/messages":              "https://gateway.example.com",
		"https://generativelanguage.googleapis.com/v1beta":     "https://generativelanguage.googleapis.com",
		"https://proxy.example.com/openai/v1/chat/completions": "https://proxy.example.com/openai",
		"http://127.0.0.1:8080/v1":                             "http://127.0.0.1:8080",
		"http://localhost:11434/":                              "http://localhost:11434",
	}
	for in, want := range valid {
		got, _, err := NormalizeLLMBaseURL(in)
		if err != nil || got != want {
			t.Fatalf("NormalizeLLMBaseURL(%q) = (%q, %v), want %q", in, got, err, want)
		}
	}
	invalid := []string{
		"",
		"   ",
		"http://api.example.com",
		"ftp://example.com",
		"https://user:pass@example.com",
		"not-a-url",
	}
	for _, in := range invalid {
		if got, _, err := NormalizeLLMBaseURL(in); err == nil {
			t.Fatalf("expected error for %q, got %q", in, got)
		}
	}
}

func TestFourProtocolsRequestAuthAndResponse(t *testing.T) {
	var mu sync.Mutex
	seen := map[string]map[string]any{}
	var respAttempts, gemAttempts atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		seen[r.URL.Path] = map[string]any{
			"auth":    r.Header.Get("Authorization"),
			"xapi":    r.Header.Get("x-api-key"),
			"xver":    r.Header.Get("anthropic-version"),
			"xgoog":   r.Header.Get("x-goog-api-key"),
			"payload": body,
		}
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/v1/chat/completions":
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"你好聊天"}}],"usage":{"prompt_tokens":10,"completion_tokens":4}}`))
		case r.URL.Path == "/v1/responses":
			if respAttempts.Add(1) == 1 {
				// First call includes reasoning.effort; reject with 400 to verify single retry without it.
				if _, has := body["reasoning"]; !has {
					t.Errorf("expected reasoning field on first responses request")
				}
				w.WriteHeader(400)
				_, _ = w.Write([]byte(`{"error":"reasoning not supported"}`))
				return
			}
			if _, has := body["reasoning"]; has {
				t.Errorf("expected reasoning field stripped on retry")
			}
			_, _ = w.Write([]byte(`{"output":[{"type":"message","content":[{"type":"output_text","text":"你好响应"}]}],"usage":{"input_tokens":11,"output_tokens":5}}`))
		case r.URL.Path == "/v1/messages":
			if _, has := body["thinking"]; has {
				t.Errorf("anthropic must omit thinking field when disable_thinking=true")
			}
			_, _ = w.Write([]byte(`{"content":[{"type":"text","text":"你好安特"}],"usage":{"input_tokens":12,"output_tokens":6}}`))
		case strings.HasPrefix(r.URL.Path, "/v1beta/models/") && strings.HasSuffix(r.URL.Path, ":generateContent"):
			if gemAttempts.Add(1) == 1 {
				gc, _ := body["generationConfig"].(map[string]any)
				if _, has := gc["thinkingConfig"]; !has {
					t.Errorf("expected thinkingConfig on first gemini request")
				}
				w.WriteHeader(400)
				_, _ = w.Write([]byte(`{"error":"thinkingConfig invalid"}`))
				return
			}
			gc, _ := body["generationConfig"].(map[string]any)
			if _, has := gc["thinkingConfig"]; has {
				t.Errorf("expected thinkingConfig stripped on retry")
			}
			_, _ = w.Write([]byte(`{"candidates":[{"content":{"parts":[{"text":"thought","thought":true},{"text":"你好双子"}]}}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":4}}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	cases := []struct {
		proto string
		model string
		want  string
	}{
		{"openai_chat", "gpt-4o-mini", "你好聊天"},
		{"openai_responses", "o4-mini", "你好响应"},
		{"anthropic", "claude-3-5-sonnet", "你好安特"},
		{"gemini", "gemini-2.5-flash", "你好双子"},
	}
	for _, tc := range cases {
		ch := Channel{
			ID: "ch_" + tc.proto, Kind: "llm", Protocol: tc.proto,
			BaseURL: srv.URL, APIKey: "sk-proto", Model: tc.model, Enabled: true,
			Params: defaultChannelParams(),
		}
		got, usedProto, err := a.translateViaChannel(httptest.NewRequest("GET", "/", nil).Context(), ch, tc.model, "Hello, world.", "zh-CN", "")
		if err != nil || usedProto != tc.proto || got != tc.want {
			t.Fatalf("protocol %s: got (%q, %q, %v), want (%q, %q, nil)", tc.proto, got, usedProto, err, tc.want, tc.proto)
		}
	}

	if seen["/v1/chat/completions"]["auth"] != "Bearer sk-proto" {
		t.Fatalf("unexpected openai_chat auth: %v", seen["/v1/chat/completions"]["auth"])
	}
	if seen["/v1/messages"]["xapi"] != "sk-proto" || seen["/v1/messages"]["xver"] != anthropicAPIVersion {
		t.Fatalf("unexpected anthropic headers: %v", seen["/v1/messages"])
	}
	gemPath := "/v1beta/models/gemini-2.5-flash:generateContent"
	if seen[gemPath]["xgoog"] != "sk-proto" {
		t.Fatalf("unexpected gemini auth: %v", seen[gemPath]["xgoog"])
	}
}

func TestAutoProbeFallback404AndNoFallback401(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		switch r.URL.Path {
		case "/v1/chat/completions":
			w.WriteHeader(404)
		case "/v1/responses":
			_, _ = w.Write([]byte(`{"output":[{"content":[{"type":"output_text","text":"探测成功"}]}]}`))
		case "/v1/messages":
			w.WriteHeader(401)
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	ch := Channel{
		ID: "ch_auto1", Label: "Auto", Kind: "llm", Protocol: "auto",
		BaseURL: srv.URL, APIKey: "sk-auto", Model: "custom-model", Enabled: true,
		Params: defaultChannelParams(),
	}
	a.mu.Lock()
	a.config.Channels = []Channel{ch}
	a.config.RouteOrder = []string{ch.ID}
	a.mu.Unlock()

	got, proto, err := a.translateViaChannel(httptest.NewRequest("GET", "/", nil).Context(), ch, "custom-model", "Hello", "zh-CN", "")
	if err != nil || proto != "openai_responses" || got != "探测成功" {
		t.Fatalf("expected fallback to openai_responses, got (%q, %q, %v)", got, proto, err)
	}
	// Verify detected protocol was remembered.
	a.mu.Lock()
	det := a.config.Channels[0].Detected["custom-model"]
	a.mu.Unlock()
	if det != "openai_responses" {
		t.Fatalf("expected detected protocol openai_responses to be saved, got %q", det)
	}

	// 401 on claude-* (prefers anthropic) in auto mode continues probing remaining protocols (task R2 #3).
	hits.Store(0)
	chAuth := Channel{
		ID: "ch_auth1", Label: "AuthFail", Kind: "llm", Protocol: "auto",
		BaseURL: srv.URL, APIKey: "sk-bad", Model: "claude-test", Enabled: true,
		Params: defaultChannelParams(),
	}
	gotAuth, protoAuth, err := a.translateViaChannel(httptest.NewRequest("GET", "/", nil).Context(), chAuth, "claude-test", "Hello", "zh-CN", "")
	if err != nil || protoAuth != "openai_responses" || gotAuth != "探测成功" {
		t.Fatalf("auto mode must continue after 401 and fallback to openai_responses, got (%q, %q, %v)", gotAuth, protoAuth, err)
	}
	if hits.Load() < 2 {
		t.Fatalf("auto mode must try subsequent protocols after 401, expected >=2 requests, got %d", hits.Load())
	}
}

func TestCircuitBreakerBackoffRetryAfterHalfOpenAndPermanent(t *testing.T) {
	now := time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC)
	br := newBreakerRegistry()
	br.now = func() time.Time { return now }

	// Doubling cooldown: 5s -> 10s -> ... capped at 5m.
	br.recordTransient("r1", "http_500", 0)
	if ok, _ := br.allow("r1"); ok {
		t.Fatal("expected route blocked during 5s cooldown")
	}
	now = now.Add(4 * time.Second)
	if ok, _ := br.allow("r1"); ok {
		t.Fatal("expected route still blocked at 4s")
	}
	now = now.Add(2 * time.Second)
	ok1, probe1 := br.allow("r1")
	ok2, _ := br.allow("r1")
	if !ok1 || !probe1 || ok2 {
		t.Fatalf("half-open must admit exactly ONE probe, got (%v,%v) and %v", ok1, probe1, ok2)
	}
	// Fail probe -> doubles to 10s.
	br.recordTransient("r1", "http_500", 0)
	now = now.Add(9 * time.Second)
	if ok, _ := br.allow("r1"); ok {
		t.Fatal("expected 10s doubled cooldown on second failure")
	}
	// Retry-After overrides exponential backoff.
	br.recordTransient("r1", "cloud_rate_limited", 30*time.Second)
	h := br.snapshot("r1", true)
	if h.Until == nil || h.Until.Sub(now) != 30*time.Second {
		t.Fatalf("expected Retry-After 30s, got %+v", h)
	}
	// Permanent 401/403 stays failed indefinitely.
	br.recordPermanent("r2", "cloud_key_required")
	now = now.Add(24 * time.Hour)
	if ok, _ := br.allow("r2"); ok {
		t.Fatal("permanent failed route must not auto-recover")
	}
	// Parse HTTP-date and integer Retry-After.
	if d := parseRetryAfter("12", now); d != 12*time.Second {
		t.Fatalf("expected 12s, got %v", d)
	}
	future := now.Add(45 * time.Second).UTC().Format(http.TimeFormat)
	if d := parseRetryAfter(future, now); d < 44*time.Second || d > 46*time.Second {
		t.Fatalf("expected ~45s from HTTP-date, got %v", d)
	}
}

func TestRouteFailoverAndModelListFormatsAndOrderValidation(t *testing.T) {
	srv1 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/chat/completions":
			w.WriteHeader(500)
		case "/v1/models":
			_, _ = w.Write([]byte(`{"data":[{"id":"m-ok","display_name":"OK Model"},{"id":"m-new"}]}`))
		}
	}))
	defer srv1.Close()

	srv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/chat/completions":
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"备选渠道译文"}}]}`))
		case "/v1beta/models":
			_, _ = w.Write([]byte(`{"models":[{"name":"models/gemini-2.5-flash","displayName":"Gemini Flash","supportedGenerationMethods":["generateContent"]},{"name":"models/embedding-001","supportedGenerationMethods":["embedContent"]}]}`))
		}
	}))
	defer srv2.Close()

	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	// Save two channels via API and verify no plaintext key returned.
	r1 := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"label": "Primary", "kind": "llm", "protocol": "openai_chat",
			"base_url": srv1.URL, "api_key": "sk-secret-1", "model": "m-ok",
			"models": map[string]any{"items": []map[string]any{{"id": "m-ok", "status": "ok", "tested_at": "2026-12-22T00:00:00Z"}}},
		},
	})
	if r1.Code != 200 || strings.Contains(r1.Body.String(), "sk-secret-1") {
		t.Fatalf("save ch1 failed or leaked key: %d %s", r1.Code, r1.Body.String())
	}
	var out1 struct {
		Channel ChannelView `json:"channel"`
	}
	_ = json.Unmarshal(r1.Body.Bytes(), &out1)
	ch1ID := out1.Channel.ID

	r2 := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"label": "Backup", "kind": "llm", "protocol": "openai_chat",
			"base_url": srv2.URL, "api_key": "sk-secret-2", "model": "m-b",
		},
	})
	var out2 struct {
		Channel ChannelView `json:"channel"`
	}
	_ = json.Unmarshal(r2.Body.Bytes(), &out2)
	ch2ID := out2.Channel.ID

	// Validate route_order rejections: duplicate, unknown id, duplicate local.
	for _, bad := range [][]string{
		{ch1ID, ch1ID},
		{"ch_missing"},
		{"local", ch1ID, "local"},
	} {
		rec := doAdminJSON(t, a, "POST", "/api/v1/channels/order", map[string]any{"route_order": bad})
		if rec.Code != 400 {
			t.Fatalf("expected 400 for route_order %v, got %d %s", bad, rec.Code, rec.Body.String())
		}
	}

	// Set valid order [ch1, ch2] and stream translate -> ch1 fails 500, segment switches to ch2 with route_id & model.
	if rec := doAdminJSON(t, a, "POST", "/api/v1/channels/order", map[string]any{"route_order": []string{ch1ID, ch2ID}}); rec.Code != 200 {
		t.Fatalf("order failed: %d %s", rec.Code, rec.Body.String())
	}
	stRec := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"source_lang": "en",
		"target_lang": "zh-CN",
		"domain":      "example.com",
		"segments":    []map[string]any{{"index": 0, "source": "Failover test line.", "priority": 0}},
	})
	if stRec.Code != 200 {
		t.Fatalf("stream failed: %d %s", stRec.Code, stRec.Body.String())
	}
	var segEv map[string]any
	sc := bufio.NewScanner(bytes.NewReader(stRec.Body.Bytes()))
	for sc.Scan() {
		var ev map[string]any
		if json.Unmarshal(sc.Bytes(), &ev) == nil && ev["type"] == "segment" {
			segEv = ev
		}
	}
	if segEv == nil || segEv["route_id"] != ch2ID || segEv["model"] != "m-b" || segEv["channel"] != "cloud" {
		t.Fatalf("expected failover to ch2 with route_id & model, got %+v", segEv)
	}

	// Fetch models for ch1 (OpenAI format) -> preserves m-ok status, adds m-new as untested.
	mRec := doAdminJSON(t, a, "POST", "/api/v1/channels/models", map[string]any{"id": ch1ID})
	if mRec.Code != 200 {
		t.Fatalf("models fetch failed: %d %s", mRec.Code, mRec.Body.String())
	}
	var mWrap struct {
		Channel ChannelView `json:"channel"`
	}
	_ = json.Unmarshal(mRec.Body.Bytes(), &mWrap)
	mOut := mWrap.Channel
	if mOut.Models == nil || len(mOut.Models.Items) != 2 || mOut.Models.Items[0].Status != "ok" || mOut.Models.Items[1].Status != "untested" {
		t.Fatalf("unexpected merged models: %+v", mOut.Models)
	}

	// Gemini models list filters generateContent & strips models/ prefix.
	gItems, err := fetchGeminiModels(httptest.NewRequest("GET", "/", nil).Context(), srv2.URL+"/v1beta/models", "sk-g")
	if err != nil || len(gItems) != 1 || gItems[0].ID != "gemini-2.5-flash" {
		t.Fatalf("unexpected gemini models: %+v err=%v", gItems, err)
	}

	// API key keep ("") vs clear (null) on channels/save, and channels/delete removes from route_order.
	keepRec := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"id": ch1ID, "label": "Primary Renamed", "kind": "llm", "protocol": "openai_chat",
			"base_url": srv1.URL, "api_key": "", "model": "m-ok",
		},
	})
	if keepRec.Code != 200 || !strings.Contains(keepRec.Body.String(), `"has_key":true`) {
		t.Fatalf("empty api_key should keep existing key: %d %s", keepRec.Code, keepRec.Body.String())
	}
	clearRec := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"id": ch1ID, "label": "Primary Cleared", "kind": "llm", "protocol": "openai_chat",
			"base_url": srv1.URL, "api_key": nil, "model": "m-ok",
		},
	})
	if clearRec.Code != 200 || !strings.Contains(clearRec.Body.String(), `"has_key":false`) {
		t.Fatalf("null api_key should clear existing key: %d %s", clearRec.Code, clearRec.Body.String())
	}
	delRec := doAdminJSON(t, a, "POST", "/api/v1/channels/delete", map[string]any{"id": ch1ID})
	if delRec.Code != 200 || strings.Contains(delRec.Body.String(), ch1ID) {
		t.Fatalf("delete should remove channel from route_order: %d %s", delRec.Code, delRec.Body.String())
	}

	// Cache stats & clear HTTP endpoints.
	csRec := doAdminJSON(t, a, "GET", "/api/v1/cache/stats", nil)
	if csRec.Code != 200 || !strings.Contains(csRec.Body.String(), `"budget_bytes"`) {
		t.Fatalf("cache stats failed: %d %s", csRec.Code, csRec.Body.String())
	}
	if bad := doAdminJSON(t, a, "POST", "/api/v1/cache/clear", map[string]any{}); bad.Code != 400 {
		t.Fatalf("empty cache/clear must return 400, got %d %s", bad.Code, bad.Body.String())
	}
	if bad2 := doAdminJSON(t, a, "POST", "/api/v1/cache/clear", map[string]any{"all": true, "model": "m-b"}); bad2.Code != 400 {
		t.Fatalf("multi-target cache/clear must return 400, got %d %s", bad2.Code, bad2.Body.String())
	}
}
