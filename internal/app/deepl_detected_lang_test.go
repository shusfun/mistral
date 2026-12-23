package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestDeepLDetectedSourceLangExposed(t *testing.T) {
	deeplSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"translations":[{"detected_source_language":"JA","text":"你好世界"}]}`))
	}))
	defer deeplSrv.Close()

	a := fixtureApp(t)
	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:      "ch_deepl_detect",
		Label:   "DeepL Detect",
		Kind:    "deepl",
		BaseURL: deeplSrv.URL,
		APIKey:  "dl-test-key",
		Enabled: true,
		Params:  defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_deepl_detect"}
	a.mu.Unlock()

	// 1. /api/v1/translate top-level detected_source_lang == "ja"
	w1 := doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
		"text":        "こんにちは世界",
		"target_lang": "zh-CN",
	})
	if w1.Code != 200 {
		t.Fatalf("/api/v1/translate failed: %d %s", w1.Code, w1.Body.String())
	}
	var rawResp map[string]any
	if err := json.Unmarshal(w1.Body.Bytes(), &rawResp); err != nil {
		t.Fatal(err)
	}
	if rawResp["detected_source_lang"] != "ja" {
		t.Fatalf("/api/v1/translate detected_source_lang = %#v, want \"ja\" (body=%s)", rawResp["detected_source_lang"], w1.Body.String())
	}

	// 2. /api/v1/translate/stream segment event (and done event) detected_source_lang == "ja"
	w2 := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"segments":    []map[string]any{{"index": 0, "source": "おはようございます"}},
		"target_lang": "zh-CN",
	})
	if w2.Code != 200 {
		t.Fatalf("/api/v1/translate/stream failed: %d %s", w2.Code, w2.Body.String())
	}
	events := readNDJSON(t, w2.Body.Bytes())
	var segEv, doneEv map[string]any
	for _, ev := range events {
		switch ev["type"] {
		case "segment":
			segEv = ev
		case "done":
			doneEv = ev
		}
	}
	if segEv == nil || segEv["detected_source_lang"] != "ja" {
		t.Fatalf("stream segment detected_source_lang = %#v, want \"ja\" (events=%+v)", segEv, events)
	}
	if doneEv == nil || doneEv["detected_source_lang"] != "ja" {
		t.Fatalf("stream done detected_source_lang = %#v, want \"ja\" (events=%+v)", doneEv, events)
	}
}

func TestDetectedSourceLangOmittedWhenMissingOrNonDeepL(t *testing.T) {
	deeplEmptySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"translations":[{"text":"译文"}]}`))
	}))
	defer deeplEmptySrv.Close()

	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"LLM译文"}}]}`))
	}))
	defer llmSrv.Close()

	cases := []struct {
		name string
		ch   Channel
	}{
		{
			name: "deepl_without_detected_field",
			ch: Channel{
				ID: "ch_dl_empty", Label: "DL Empty", Kind: "deepl",
				BaseURL: deeplEmptySrv.URL, APIKey: "dl-key", Enabled: true, Params: defaultChannelParams(),
			},
		},
		{
			name: "non_deepl_openai",
			ch: Channel{
				ID: "ch_llm", Label: "LLM", Kind: "llm", Protocol: "openai_chat",
				BaseURL: llmSrv.URL, APIKey: "sk-key", Model: "gpt-test", Enabled: true, Params: defaultChannelParams(),
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			a := fixtureApp(t)
			a.mu.Lock()
			a.config.Channels = []Channel{tc.ch}
			a.config.RouteOrder = []string{tc.ch.ID}
			a.mu.Unlock()

			w1 := doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
				"text": "Hello world", "target_lang": "zh-CN",
			})
			if w1.Code != 200 {
				t.Fatalf("translate failed: %d %s", w1.Code, w1.Body.String())
			}
			var resp1 map[string]any
			_ = json.Unmarshal(w1.Body.Bytes(), &resp1)
			if _, exists := resp1["detected_source_lang"]; exists {
				t.Fatalf("expected detected_source_lang omitted, got %s", w1.Body.String())
			}

			w2 := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
				"segments": []map[string]any{{"index": 0, "source": "Another sentence"}}, "target_lang": "zh-CN",
			})
			if w2.Code != 200 {
				t.Fatalf("stream failed: %d %s", w2.Code, w2.Body.String())
			}
			for _, ev := range readNDJSON(t, w2.Body.Bytes()) {
				if _, exists := ev["detected_source_lang"]; exists {
					t.Fatalf("expected detected_source_lang omitted in stream event: %+v", ev)
				}
			}
		})
	}
}
