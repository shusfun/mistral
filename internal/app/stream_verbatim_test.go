package app

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/shusfun/mistral/internal/store"
)

func TestTranslateStreamSkipsVerbatimFencedCode(t *testing.T) {
	a := fixtureApp(t)
	var mu sync.Mutex
	var seenBodies []string
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		seenBodies = append(seenBodies, string(b))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		var parsed struct {
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
		}
		if json.Unmarshal(b, &parsed) == nil {
			for _, m := range parsed.Messages {
				if m.Role == "user" && strings.Contains(m.Content, "<<<SEG:t0") {
					_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"[{\"id\":\"t0\",\"text\":\"已翻译\"},{\"id\":\"t1\",\"text\":\"已翻译\"}]"}}]}`))
					return
				}
			}
		}
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"已翻译"}}]}`))
	}))
	defer cloudSrv.Close()

	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_stream_verbatim",
		Label:    "Stream Verbatim",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-test-stream-verbatim",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_stream_verbatim"}
	a.mu.Unlock()

	codeBlock := "```js\n  function add(a, b) {\n\n    return a + b;\n  }\n```"
	w := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"segments": []map[string]any{
			{"index": 0, "source": "First intro paragraph."},
			{"index": 1, "source": codeBlock},
			{"index": 2, "source": "Last summary paragraph."},
		},
		"source_lang": "en",
		"target_lang": "zh-CN",
	})
	if w.Code != 200 {
		t.Fatalf("expected 200, got %d %s", w.Code, w.Body.String())
	}

	events := readNDJSON(t, w.Body.Bytes())
	byIdx := map[int]map[string]any{}
	var doneEv map[string]any
	for _, ev := range events {
		switch ev["type"] {
		case "segment":
			idx := int(ev["index"].(float64))
			byIdx[idx] = ev
		case "done":
			doneEv = ev
		}
	}
	if doneEv == nil || int(doneEv["completed"].(float64)) != 3 || int(doneEv["failed"].(float64)) != 0 {
		t.Fatalf("unexpected done event: %+v (all=%+v)", doneEv, events)
	}
	if byIdx[0]["translation"] != "已翻译" || byIdx[2]["translation"] != "已翻译" {
		t.Fatalf("expected prose segments translated, got idx0=%+v idx2=%+v", byIdx[0], byIdx[2])
	}
	codeEv := byIdx[1]
	if codeEv == nil {
		t.Fatalf("missing code segment event: %+v", events)
	}
	if codeEv["translation"] != codeBlock {
		t.Fatalf("verbatim code block altered:\n got=%q\nwant=%q", codeEv["translation"], codeBlock)
	}
	if codeEv["channel"] != "verbatim" || codeEv["source_kind"] != "verbatim" {
		t.Fatalf("expected channel/source_kind=verbatim, got %+v", codeEv)
	}

	mu.Lock()
	calls := append([]string(nil), seenBodies...)
	mu.Unlock()
	if len(calls) != 1 {
		t.Fatalf("expected 1 batched upstream call (prose only), got %d: %v", len(calls), calls)
	}
	for i, body := range calls {
		if strings.Contains(body, "function add") || strings.Contains(body, "```js") {
			t.Fatalf("upstream call %d leaked verbatim code block: %s", i, body)
		}
	}

	if st := a.ensureTranslationStore(); st != nil {
		lk, err := st.LookupBatch(t.Context(), []store.LookupItem{{
			Source:     codeBlock,
			SourceLang: "en",
			TargetLang: "zh-CN",
			Domain:     "*",
		}}, store.LookupOptions{Scopes: []string{"cloud:ch_stream_verbatim"}})
		if err != nil {
			t.Fatalf("lookup batch: %v", err)
		}
		if lk.Hits != 0 || lk.Translations[0] != nil {
			t.Fatalf("verbatim code block must not be cached, got hits=%d tr=%v", lk.Hits, lk.Translations[0])
		}
	}
}

func TestTranslateStreamCodeOnlyAndLimitExclusion(t *testing.T) {
	a := fixtureApp(t)
	var called bool
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		w.WriteHeader(500)
	}))
	defer cloudSrv.Close()

	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_stream_only_code",
		Label:    "Stream Only Code",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-test-code",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_stream_only_code"}
	a.mu.Unlock()

	longCode := "  ```go\n  " + strings.Repeat("x", 8500) + "\n  ```"
	w := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"segments": []map[string]any{
			{"index": 0, "source": longCode},
		},
		"source_lang": "en",
		"target_lang": "zh-CN",
	})
	if w.Code != 200 {
		t.Fatalf("expected long verbatim code block to succeed without hitting C4 limit, got %d %s", w.Code, w.Body.String())
	}
	if called {
		t.Fatal("upstream must not be called for code-only stream request")
	}
	events := readNDJSON(t, w.Body.Bytes())
	if len(events) != 2 {
		t.Fatalf("expected segment + done events, got %d: %+v", len(events), events)
	}
	seg := events[0]
	if seg["type"] != "segment" || seg["channel"] != "verbatim" || seg["source_kind"] != "verbatim" || seg["translation"] != longCode {
		raw, _ := json.Marshal(seg)
		t.Fatalf("unexpected verbatim segment event: %s", raw)
	}
	done := events[1]
	if done["type"] != "done" || int(done["completed"].(float64)) != 1 || int(done["failed"].(float64)) != 0 {
		t.Fatalf("unexpected done event: %+v", done)
	}
}

func TestTranslateStreamFenceVariants(t *testing.T) {
	a := fixtureApp(t)
	var mu sync.Mutex
	var seenBodies []string
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		seenBodies = append(seenBodies, string(b))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		var parsed struct {
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
		}
		if json.Unmarshal(b, &parsed) == nil {
			for _, m := range parsed.Messages {
				if m.Role == "user" && strings.Contains(m.Content, "<<<SEG:t0") {
					_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"[{\"id\":\"t0\",\"text\":\"已翻译\"},{\"id\":\"t1\",\"text\":\"已翻译\"}]"}}]}`))
					return
				}
			}
		}
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"已翻译"}}]}`))
	}))
	defer cloudSrv.Close()

	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_stream_variants",
		Label:    "Variants",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-test-variants",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_stream_variants"}
	a.mu.Unlock()

	tildeBlock := "~~~py\n  print(1)\n~~~"
	unclosedBlock := "```sh\n  echo hello\n"
	mixedBlock := "```js\nconst a = 1;\n```\n\nTranslate this trailing prose."
	w := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"segments": []map[string]any{
			{"index": 0, "source": tildeBlock},
			{"index": 1, "source": unclosedBlock},
			{"index": 2, "source": mixedBlock},
		},
		"source_lang": "en",
		"target_lang": "zh-CN",
	})
	if w.Code != 200 {
		t.Fatalf("expected 200, got %d %s", w.Code, w.Body.String())
	}
	events := readNDJSON(t, w.Body.Bytes())
	byIdx := map[int]map[string]any{}
	for _, ev := range events {
		if ev["type"] == "segment" {
			byIdx[int(ev["index"].(float64))] = ev
		}
	}
	if byIdx[0]["source_kind"] != "verbatim" || byIdx[0]["translation"] != tildeBlock {
		t.Fatalf("tilde fence should be verbatim: %+v", byIdx[0])
	}
	if byIdx[1]["source_kind"] != "verbatim" || byIdx[1]["translation"] != unclosedBlock {
		t.Fatalf("unclosed fence should be verbatim: %+v", byIdx[1])
	}
	if byIdx[2]["source_kind"] == "verbatim" || byIdx[2]["translation"] != "已翻译" {
		t.Fatalf("mixed fence+prose should NOT be verbatim: %+v", byIdx[2])
	}
	mu.Lock()
	defer mu.Unlock()
	if len(seenBodies) != 1 {
		t.Fatalf("expected only 1 upstream call for mixed block, got %d", len(seenBodies))
	}
}
