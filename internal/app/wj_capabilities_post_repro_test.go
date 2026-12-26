package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestWJ_CapabilitiesPostRepro(t *testing.T) {
	a := fixtureApp(t)
	a.mu.Lock()
	a.config.Engine = `C:\nonexistent\should-not-run-mistralrs.exe`
	a.mu.Unlock()
	h := a.Handler()

	extID := "epficbaecbjclndbkkkdoliihpnbdejm"
	extOrigin := "chrome-extension://" + extID
	extTok := pairClientToken(t, a, "browser_extension", extID, extOrigin)
	t3Tok := pairClientToken(t, a, "t3_powertools", "wj-cap-t3-client", "")

	// 1) Extension token + valid Origin POST with {}, empty body, or ignored body -> 200 with limits, no engine.
	for _, tc := range []struct {
		name string
		body string
	}{
		{name: "json_empty_obj", body: `{}`},
		{name: "empty_body", body: ``},
		{name: "ignored_fields", body: `{"unused":true,"nested":{"a":1}}`},
	} {
		t.Run("ext_post_with_origin_"+tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:19820/api/v1/capabilities", strings.NewReader(tc.body))
			req.Host = "127.0.0.1:19820"
			req.Header.Set("Origin", extOrigin)
			req.Header.Set("Authorization", "Bearer "+extTok)
			if tc.body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("POST /api/v1/capabilities (%s) status = %d, want 200; body=%s", tc.name, rec.Code, rec.Body.String())
			}
			if got := rec.Header().Get("Access-Control-Allow-Origin"); got != extOrigin {
				t.Fatalf("Access-Control-Allow-Origin = %q, want %q", got, extOrigin)
			}
			var payload map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
				t.Fatalf("decode capabilities resp: %v", err)
			}
			if _, hasEngine := payload["engine"]; hasEngine {
				t.Fatalf("extension capabilities response must omit engine path, got %v", payload["engine"])
			}
			limits, ok := payload["limits"].(map[string]any)
			if !ok || limits["max_segments"] == nil || limits["max_segment_chars"] == nil || limits["max_total_chars"] == nil {
				t.Fatalf("extension POST capabilities missing limits: %+v", payload)
			}
		})
	}

	// 2) Negative: extension token POST without Origin must remain 401.
	t.Run("ext_post_without_origin_rejected", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:19820/api/v1/capabilities", strings.NewReader(`{}`))
		req.Host = "127.0.0.1:19820"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+extTok)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("extension POST /api/v1/capabilities without Origin status = %d, want 401; body=%s", rec.Code, rec.Body.String())
		}
	})

	// 3) GET remains 200 for non-extension clients (T3 token without Origin and admin token).
	for _, tc := range []struct {
		name  string
		token string
	}{
		{name: "t3_token", token: t3Tok},
		{name: "admin_token", token: a.token()},
	} {
		t.Run("get_kept_"+tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:19820/api/v1/capabilities", nil)
			req.Host = "127.0.0.1:19820"
			req.Header.Set("Authorization", "Bearer "+tc.token)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("GET /api/v1/capabilities (%s) status = %d, want 200; body=%s", tc.name, rec.Code, rec.Body.String())
			}
			var payload map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
				t.Fatalf("decode capabilities resp: %v", err)
			}
			limits, ok := payload["limits"].(map[string]any)
			if !ok || limits["max_segments"] == nil {
				t.Fatalf("GET capabilities missing limits: %+v", payload)
			}
		})
	}
}
