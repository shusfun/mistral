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
	"testing"
)

func TestLegacyDailyQuotaFieldsDroppedAndCloudRequestsAllowed(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"测试译文"}}],"usage":{"prompt_tokens":20,"completion_tokens":10}}`))
	}))
	defer srv.Close()

	dir := t.TempDir()
	statePath := filepath.Join(dir, "state.json")
	legacy := map[string]any{
		"config": map[string]any{
			"token":               "admin-tok-test",
			"language":            "zh-CN",
			"backend":             "auto",
			"daily_request_limit": 1,
			"daily_token_limit":   10,
			"route_order":         []string{"ch_quota1"},
			"channels": []map[string]any{{
				"id":       "ch_quota1",
				"label":    "Mock Cloud",
				"kind":     "llm",
				"protocol": "openai_chat",
				"base_url": srv.URL,
				"api_key":  "sk-test",
				"model":    "gpt-4o-mini",
				"enabled":  true,
			}},
		},
	}
	raw, err := json.Marshal(legacy)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(statePath, raw, 0600); err != nil {
		t.Fatal(err)
	}

	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("expected legacy state.json with daily limit fields to load without error, got %v", err)
	}
	defer a.Close()

	savedBytes, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	saved := string(savedBytes)
	if strings.Contains(saved, `"daily_request_limit"`) || strings.Contains(saved, `"daily_token_limit"`) {
		t.Errorf("expected removed daily limit fields to be dropped on save, got:\n%s", saved)
	}

	// Send two distinct cloud translation requests that exceed the legacy limits
	// (daily_request_limit=1, daily_token_limit=10). Both must succeed.
	for i, src := range []string{"First sentence beyond limit.", "Second sentence beyond limit."} {
		rec := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
			"source_lang": "en",
			"target_lang": "zh-CN",
			"domain":      "example.com",
			"segments":    []map[string]any{{"index": i, "source": src, "priority": 0}},
		})
		if rec.Code != 200 {
			t.Fatalf("request %d failed with HTTP %d: %s", i+1, rec.Code, rec.Body.String())
		}
		var segEv map[string]any
		sc := bufio.NewScanner(bytes.NewReader(rec.Body.Bytes()))
		for sc.Scan() {
			var ev map[string]any
			if json.Unmarshal(sc.Bytes(), &ev) == nil && ev["type"] == "segment" {
				segEv = ev
			}
		}
		if segEv == nil {
			t.Fatalf("request %d missing segment event: %s", i+1, rec.Body.String())
		}
		if errVal, _ := segEv["error"].(string); errVal != "" {
			t.Fatalf("request %d rejected by cloud request path: error=%q event=%+v", i+1, errVal, segEv)
		}
		if tr, _ := segEv["translation"].(string); tr != "测试译文" {
			t.Fatalf("request %d unexpected translation: %+v", i+1, segEv)
		}
	}

	// Daily usage statistics must still be recorded after removing limits.
	st := a.ensureTranslationStore()
	if st == nil {
		t.Fatal("expected translation store to be initialized")
	}
	summary, err := st.UsageSummary()
	if err != nil {
		t.Fatal(err)
	}
	if summary.TodayCloudRequests != 2 || summary.TodayCloudTokens != 60 {
		t.Fatalf("expected daily usage stats to record 2 requests / 60 tokens, got req=%d tok=%d", summary.TodayCloudRequests, summary.TodayCloudTokens)
	}

	// Settings API must reject removed limit fields instead of silently accepting them.
	for _, field := range []string{"daily_request_limit", "daily_token_limit"} {
		rec := doAdminJSON(t, a, "POST", "/api/v1/settings", map[string]any{field: 5})
		if rec.Code != 400 {
			t.Fatalf("expected 400 for removed settings field %q, got %d %s", field, rec.Code, rec.Body.String())
		}
	}
}
