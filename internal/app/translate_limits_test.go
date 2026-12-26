package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestTranslateLimitsC4AndCapabilities(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()

	// 1. /api/v1/capabilities returns limits matching C4.
	capW := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/capabilities", "", map[string]string{
		"Authorization": "Bearer " + a.token(),
	})
	if capW.Code != 200 {
		t.Fatalf("capabilities failed: %d %s", capW.Code, capW.Body.String())
	}
	var capOut struct {
		Limits struct {
			MaxSegments     int `json:"max_segments"`
			MaxSegmentChars int `json:"max_segment_chars"`
			MaxTotalChars   int `json:"max_total_chars"`
		} `json:"limits"`
	}
	if err := json.Unmarshal(capW.Body.Bytes(), &capOut); err != nil {
		t.Fatal(err)
	}
	if capOut.Limits.MaxSegments != 256 || capOut.Limits.MaxSegmentChars != 8000 || capOut.Limits.MaxTotalChars != 64000 {
		t.Fatalf("unexpected capabilities limits: %+v", capOut.Limits)
	}

	// 2. /api/v1/translate: 257 paragraphs -> 400 translation_too_many_segments.
	w := doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
		"text": strings.Repeat("Paragraph.\n\n", 257),
	})
	if w.Code != 400 || !strings.Contains(w.Body.String(), "translation_too_many_segments") {
		t.Fatalf(">256 paragraphs want 400 translation_too_many_segments, got %d %s", w.Code, w.Body.String())
	}

	// 3. /api/v1/translate: single segment > 8000 runes -> 400 translation_segment_too_long.
	w = doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
		"text": strings.Repeat("中", 8001),
	})
	if w.Code != 400 || !strings.Contains(w.Body.String(), "translation_segment_too_long") {
		t.Fatalf(">8000 runes want 400 translation_segment_too_long, got %d %s", w.Code, w.Body.String())
	}

	// 4. /api/v1/translate: total > 64000 runes -> 400 translation_total_too_long.
	w = doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
		"text": strings.Repeat(strings.Repeat("a", 8000)+"\n\n", 9),
	})
	if w.Code != 400 || !strings.Contains(w.Body.String(), "translation_total_too_long") {
		t.Fatalf(">64000 total runes want 400 translation_total_too_long, got %d %s", w.Code, w.Body.String())
	}

	// 5. /api/v1/translate: 8000 CJK runes (24000 bytes) with ready_only=true MUST pass input validation before 409.
	w = doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
		"text":       strings.Repeat("中", 8000),
		"ready_only": true,
	})
	if w.Code != 409 {
		t.Fatalf("8000 CJK runes ready_only should reach 409 (not 400), got %d %s", w.Code, w.Body.String())
	}

	// 6. ready_only validation order: invalid input with ready_only=true MUST return 400, NOT 409!
	w = doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
		"text":       strings.Repeat("a", 8001),
		"ready_only": true,
	})
	if w.Code != 400 || !strings.Contains(w.Body.String(), "translation_segment_too_long") {
		t.Fatalf("ready_only with oversized input must return 400 first, got %d %s", w.Code, w.Body.String())
	}

	// 7. /api/v1/translate/lookup: C4 limits & C1 codes.
	w = doAdminJSON(t, a, "POST", "/api/v1/translate/lookup", map[string]any{"items": []any{}})
	if w.Code != 400 || !strings.Contains(w.Body.String(), "translation_input_empty") {
		t.Fatalf("empty lookup want 400 translation_input_empty, got %d %s", w.Code, w.Body.String())
	}
	items257 := make([]map[string]any, 257)
	for i := range items257 {
		items257[i] = map[string]any{"source": "hello", "source_lang": "en", "target_lang": "zh-CN", "domain": "*"}
	}
	w = doAdminJSON(t, a, "POST", "/api/v1/translate/lookup", map[string]any{"items": items257})
	if w.Code != 400 || !strings.Contains(w.Body.String(), "translation_too_many_segments") {
		t.Fatalf("lookup >256 want 400 translation_too_many_segments, got %d %s", w.Code, w.Body.String())
	}
	w = doAdminJSON(t, a, "POST", "/api/v1/translate/lookup", map[string]any{
		"items": []map[string]any{{"source": strings.Repeat("中", 8001), "source_lang": "zh", "target_lang": "en", "domain": "*"}},
	})
	if w.Code != 400 || !strings.Contains(w.Body.String(), "translation_segment_too_long") {
		t.Fatalf("lookup >8000 runes want 400 translation_segment_too_long, got %d %s", w.Code, w.Body.String())
	}

	// 8. /api/v1/revisions: >8000 runes rejected, lowercase invalid_translation.
	w = doAdminJSON(t, a, "POST", "/api/v1/revisions", map[string]any{
		"source":      strings.Repeat("中", 8001),
		"translation": "too long",
	})
	if w.Code != 400 || !strings.Contains(w.Body.String(), "translation_segment_too_long") {
		t.Fatalf("revision >8000 runes want 400 translation_segment_too_long, got %d %s", w.Code, w.Body.String())
	}
	w = doAdminJSON(t, a, "POST", "/api/v1/revisions", map[string]any{
		"source":      "hello",
		"translation": "",
	})
	if w.Code != 400 || !strings.Contains(w.Body.String(), "invalid_translation") {
		t.Fatalf("bad revision want lowercase invalid_translation, got %d %s", w.Code, w.Body.String())
	}

	// 9. Unknown explicit model returns 404 deployment_unknown across endpoints.
	for _, tc := range []struct {
		path string
		body map[string]any
	}{
		{"/api/v1/translate", map[string]any{"text": "hi", "model": "nonexistent-model"}},
		{"/api/v1/translate/lookup", map[string]any{"items": []map[string]any{{"source": "hi"}}, "model": "nonexistent-model"}},
		{"/api/v1/translate/stream", map[string]any{"segments": []map[string]any{{"index": 0, "source": "hi"}}, "model": "nonexistent-model"}},
	} {
		w := doAdminJSON(t, a, "POST", tc.path, tc.body)
		if w.Code != 404 || !strings.Contains(w.Body.String(), "deployment_unknown") {
			t.Fatalf("%s unknown model want 404 deployment_unknown, got %d %s", tc.path, w.Code, w.Body.String())
		}
	}

	// 10. Forward-compat: translate & heartbeat tolerate unknown fields.
	w = doAdminJSON(t, a, "POST", "/api/v1/translate/lookup", map[string]any{
		"items":        []map[string]any{{"source": "hi", "source_lang": "en", "target_lang": "zh-CN", "domain": "*"}},
		"future_field": "ignored",
	})
	if w.Code != 200 {
		t.Fatalf("lookup must tolerate unknown fields, got %d %s", w.Code, w.Body.String())
	}
	w = doAdminJSON(t, a, "POST", "/api/v1/extension/heartbeat", map[string]any{
		"version":      "1.0.0",
		"future_field": true,
	})
	if w.Code != 200 {
		t.Fatalf("heartbeat must tolerate unknown fields, got %d %s", w.Code, w.Body.String())
	}
}

func TestTranslateLocalRouteDisabledAndDefaultTargetLangAndRetryAfter(t *testing.T) {
	a := fixtureApp(t)
	var seenPrompt atomic.Value
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		seenPrompt.Store(body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(503)
		w.Header().Set("Retry-After", "7")
		_, _ = w.Write([]byte(`{"error":"busy"}`))
	}))
	defer cloudSrv.Close()

	a.mu.Lock()
	a.config.DefaultTargetLang = "ja"
	a.config.Channels = []Channel{{
		ID:       "ch_cloud_only",
		Label:    "Cloud Only",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-test-key",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	// local is NOT in route_order!
	a.config.RouteOrder = []string{"ch_cloud_only"}
	a.mu.Unlock()

	// 1. routing=local-only when local absent must return local_route_disabled (both translate & stream).
	w := doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
		"text":    "hello",
		"routing": "local-only",
	})
	if w.Code != 503 || !strings.Contains(w.Body.String(), "local_route_disabled") {
		t.Fatalf("translate local-only without local route want 503 local_route_disabled, got %d %s", w.Code, w.Body.String())
	}
	w = doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"segments": []map[string]any{{"index": 0, "source": "hello"}},
		"routing":  "local-only",
	})
	if w.Code != 503 || !strings.Contains(w.Body.String(), "local_route_disabled") {
		t.Fatalf("stream local-only without local route want 503 local_route_disabled, got %d %s", w.Code, w.Body.String())
	}

	// 2. /api/v1/translate returning 503 must include Retry-After header and use DefaultTargetLang (ja).
	w = doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
		"text":        "hello world",
		"target_lang": "auto",
	})
	if w.Code != 503 {
		t.Fatalf("expected 503 from failing cloud, got %d %s", w.Code, w.Body.String())
	}
	if ra := w.Header().Get("Retry-After"); ra == "" {
		t.Fatalf("503 /api/v1/translate must include Retry-After header, headers=%v", w.Header())
	}
	if p := seenPrompt.Load(); p != nil {
		b, _ := json.Marshal(p)
		if !strings.Contains(string(b), "Japanese") && !strings.Contains(string(b), "ja") && !strings.Contains(string(b), "日文") {
			t.Fatalf("expected DefaultTargetLang=ja in cloud prompt, got %s", string(b))
		}
	}
}

func TestTranslateDesktopSharesChannelSemaphore(t *testing.T) {
	a := fixtureApp(t)
	var inflight atomic.Int32
	var maxInflight atomic.Int32
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur := inflight.Add(1)
		for {
			prev := maxInflight.Load()
			if cur <= prev || maxInflight.CompareAndSwap(prev, cur) {
				break
			}
		}
		time.Sleep(80 * time.Millisecond)
		inflight.Add(-1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"译文"}}]}`))
	}))
	defer cloudSrv.Close()

	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_sem_test",
		Label:    "Sem Test",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-test-sem",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_sem_test"}
	a.mu.Unlock()

	done := make(chan struct{}, 6)
	for i := 0; i < 6; i++ {
		go func(idx int) {
			defer func() { done <- struct{}{} }()
			b, _ := json.Marshal(map[string]any{"text": "unique sentence " + string(rune('A'+idx))})
			req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate", bytes.NewReader(b))
			req.Header.Set("Authorization", "Bearer "+a.token())
			req.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			a.Handler().ServeHTTP(w, req)
		}(i)
	}
	for i := 0; i < 6; i++ {
		<-done
	}
	if maxInflight.Load() > cloudChannelConcurrency {
		t.Fatalf("translateDesktop exceeded shared channel concurrency %d: saw %d", cloudChannelConcurrency, maxInflight.Load())
	}
}
