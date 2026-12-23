package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTranslateRecordsUpstreamErrorDetail(t *testing.T) {
	const secret = "sk-secret-rw1-429"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":{"message":"rate limit hit for key ` + secret + ` try later"}}`))
	}))
	defer upstream.Close()

	a := fixtureApp(t)
	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_429",
		Label:    "RL429",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  upstream.URL,
		APIKey:   secret,
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_429"}
	a.mu.Unlock()
	h := a.Handler()

	t.Run("translate", func(t *testing.T) {
		a.ensureBreakers().reset("ch_429")
		body, _ := json.Marshal(map[string]any{
			"text":        "Hello world",
			"target_lang": "zh-CN",
			"routing":     "cloud-only",
		})
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		health := a.routeHealthSnapshot()["ch_429"]
		if health.State != "cooldown" {
			t.Fatalf("expected cooldown, got %+v (resp %d %s)", health, rec.Code, rec.Body.String())
		}
		if !strings.Contains(health.LastErrorDetail, "rate limit hit") {
			t.Fatalf("expected last_error_detail to contain upstream text, got %+v", health)
		}
		if strings.Contains(health.LastErrorDetail, secret) {
			t.Fatalf("last_error_detail leaked secret: %q", health.LastErrorDetail)
		}
	})

	t.Run("translate_stream", func(t *testing.T) {
		a.ensureBreakers().reset("ch_429")
		body, _ := json.Marshal(map[string]any{
			"source_lang": "en",
			"target_lang": "zh-CN",
			"routing":     "cloud-only",
			"segments":    []map[string]any{{"index": 0, "source": "Hello stream"}},
		})
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		health := a.routeHealthSnapshot()["ch_429"]
		if health.State != "cooldown" {
			t.Fatalf("expected cooldown, got %+v (resp %d %s)", health, rec.Code, rec.Body.String())
		}
		if !strings.Contains(health.LastErrorDetail, "rate limit hit") {
			t.Fatalf("expected last_error_detail to contain upstream text, got %+v", health)
		}
		if strings.Contains(health.LastErrorDetail, secret) {
			t.Fatalf("last_error_detail leaked secret: %q", health.LastErrorDetail)
		}
	})
}

func TestTranslatePermanentRecordsUpstreamErrorDetail(t *testing.T) {
	const secret = "sk-secret-rw1-401"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"invalid api key ` + secret + `"}}`))
	}))
	defer upstream.Close()

	a := fixtureApp(t)
	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_401",
		Label:    "Auth401",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  upstream.URL,
		APIKey:   secret,
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_401"}
	a.mu.Unlock()
	h := a.Handler()

	t.Run("translate", func(t *testing.T) {
		a.ensureBreakers().reset("ch_401")
		body, _ := json.Marshal(map[string]any{
			"text":        "Hello auth",
			"target_lang": "zh-CN",
			"routing":     "cloud-only",
		})
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		health := a.routeHealthSnapshot()["ch_401"]
		if health.State != "failed" {
			t.Fatalf("expected failed, got %+v (resp %d %s)", health, rec.Code, rec.Body.String())
		}
		if !strings.Contains(health.LastErrorDetail, "invalid api key") {
			t.Fatalf("expected last_error_detail to contain upstream text, got %+v", health)
		}
		if strings.Contains(health.LastErrorDetail, secret) {
			t.Fatalf("last_error_detail leaked secret: %q", health.LastErrorDetail)
		}
	})

	t.Run("translate_stream", func(t *testing.T) {
		a.ensureBreakers().reset("ch_401")
		body, _ := json.Marshal(map[string]any{
			"source_lang": "en",
			"target_lang": "zh-CN",
			"routing":     "cloud-only",
			"segments":    []map[string]any{{"index": 0, "source": "Hello auth stream"}},
		})
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		health := a.routeHealthSnapshot()["ch_401"]
		if health.State != "failed" {
			t.Fatalf("expected failed, got %+v (resp %d %s)", health, rec.Code, rec.Body.String())
		}
		if !strings.Contains(health.LastErrorDetail, "invalid api key") {
			t.Fatalf("expected last_error_detail to contain upstream text, got %+v", health)
		}
		if strings.Contains(health.LastErrorDetail, secret) {
			t.Fatalf("last_error_detail leaked secret: %q", health.LastErrorDetail)
		}
	})
}

func TestTranslateMultiRouteErrorPrefersCloudOverMissingLocal(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":{"message":"upstream exploded"}}`))
	}))
	defer upstream.Close()

	makeApp := func(order []string, fastlane bool) *App {
		a := fixtureApp(t)
		a.mu.Lock()
		a.config.Engine = ""
		a.config.Model = ""
		a.config.AutoStart = true
		a.config.ColdStartFastlane = fastlane
		a.config.Channels = []Channel{{
			ID:       "ch_500",
			Label:    "Boom500",
			Kind:     "llm",
			Protocol: "openai_chat",
			BaseURL:  upstream.URL,
			APIKey:   "sk-boom",
			Model:    "gpt-test",
			Enabled:  true,
			Params:   defaultChannelParams(),
		}}
		a.config.RouteOrder = order
		a.mu.Unlock()
		return a
	}

	t.Run("translate_cloud_then_local", func(t *testing.T) {
		a := makeApp([]string{"ch_500", "local"}, false)
		body, _ := json.Marshal(map[string]any{
			"text":        "Hello fallback",
			"target_lang": "zh-CN",
			"routing":     "local-first",
		})
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		a.Handler().ServeHTTP(rec, req)

		var out struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		if out.Error.Code != "http_500" {
			t.Fatalf("expected http_500 over missing local, got %d %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("translate_stream_local_then_cloud_fastlane", func(t *testing.T) {
		a := makeApp([]string{"local", "ch_500"}, true)
		body, _ := json.Marshal(map[string]any{
			"source_lang": "en",
			"target_lang": "zh-CN",
			"routing":     "local-first",
			"segments":    []map[string]any{{"index": 0, "source": "Fastlane 500", "priority": 0}},
		})
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		a.Handler().ServeHTTP(rec, req)

		var segErr string
		for _, line := range strings.Split(strings.TrimSpace(rec.Body.String()), "\n") {
			var ev map[string]any
			if json.Unmarshal([]byte(line), &ev) == nil && ev["type"] == "segment" {
				if e, ok := ev["error"].(string); ok {
					segErr = e
				}
			}
		}
		if segErr != "http_500" {
			t.Fatalf("expected segment error http_500, got %q (body: %s)", segErr, rec.Body.String())
		}
	})

	t.Run("translate_stream_cloud_then_local", func(t *testing.T) {
		a := makeApp([]string{"ch_500", "local"}, false)
		body, _ := json.Marshal(map[string]any{
			"source_lang": "en",
			"target_lang": "zh-CN",
			"routing":     "local-first",
			"segments":    []map[string]any{{"index": 0, "source": "Cloud then local 500", "priority": 0}},
		})
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		a.Handler().ServeHTTP(rec, req)

		var segErr string
		for _, line := range strings.Split(strings.TrimSpace(rec.Body.String()), "\n") {
			var ev map[string]any
			if json.Unmarshal([]byte(line), &ev) == nil && ev["type"] == "segment" {
				if e, ok := ev["error"].(string); ok {
					segErr = e
				}
			}
		}
		if segErr != "http_500" {
			t.Fatalf("expected segment error http_500, got %q (body: %s)", segErr, rec.Body.String())
		}
	})
}
