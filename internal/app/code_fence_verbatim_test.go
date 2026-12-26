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

func TestTranslateDesktopSkipsVerbatimFencedCode(t *testing.T) {
	a := fixtureApp(t)
	var mu sync.Mutex
	var seenBodies []string
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		seenBodies = append(seenBodies, string(b))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		// The two prose paragraphs arrive as one batch (ADR 0018).
		if strings.Contains(string(b), `\u003c\u003c\u003cSEG:t0`) {
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"[{\"id\":\"t0\",\"text\":\"已翻译\"},{\"id\":\"t1\",\"text\":\"已翻译\"}]"}}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"已翻译"}}]}`))
	}))
	defer cloudSrv.Close()

	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_verbatim_test",
		Label:    "Verbatim Test",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-test-verbatim",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_verbatim_test"}
	a.mu.Unlock()

	codeBlock := "```js\n  function add(a, b) {\n\n    return a + b;\n  }\n```"
	input := "First intro paragraph.\n\n" + codeBlock + "\n\nLast summary paragraph."

	w := doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
		"text":        input,
		"source_lang": "en",
		"target_lang": "zh-CN",
	})
	if w.Code != 200 {
		t.Fatalf("expected 200, got %d %s", w.Code, w.Body.String())
	}

	var resp TranslateResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(resp.Segments) != 3 {
		t.Fatalf("expected 3 segments, got %d: %+v", len(resp.Segments), resp.Segments)
	}
	if resp.Segments[0].Translation != "已翻译" || resp.Segments[2].Translation != "已翻译" {
		t.Fatalf("expected prose segments translated, got %+v", resp.Segments)
	}
	seg := resp.Segments[1]
	if seg.Source != codeBlock || seg.RawSource != codeBlock || seg.Translation != codeBlock {
		t.Fatalf("verbatim code block altered:\n got source=%q raw=%q translation=%q\nwant=%q", seg.Source, seg.RawSource, seg.Translation, codeBlock)
	}
	if seg.SourceKind != "verbatim" || seg.Channel != "verbatim" {
		t.Fatalf("expected source_kind/channel=verbatim, got %+v", seg)
	}

	mu.Lock()
	calls := append([]string(nil), seenBodies...)
	mu.Unlock()
	if len(calls) != 1 {
		t.Fatalf("expected 1 batched upstream call (only prose), got %d: %v", len(calls), calls)
	}
	for i, body := range calls {
		if strings.Contains(body, "function add") || strings.Contains(body, "```js") {
			t.Fatalf("upstream call %d leaked verbatim code block: %s", i, body)
		}
	}

	// Ensure verbatim code block was NOT written to model cache.
	if st := a.ensureTranslationStore(); st != nil {
		lk, err := st.LookupBatch(t.Context(), []store.LookupItem{{
			Source:     codeBlock,
			SourceLang: "en",
			TargetLang: "zh-CN",
			Domain:     "*",
		}}, store.LookupOptions{Scopes: []string{"cloud:ch_verbatim_test"}})
		if err != nil {
			t.Fatalf("lookup batch: %v", err)
		}
		if lk.Hits != 0 || lk.Translations[0] != nil {
			t.Fatalf("verbatim code block must not be cached, got hits=%d tr=%v", lk.Hits, lk.Translations[0])
		}
	}
}

func TestTranslateDesktopCodeOnlyIndentAndLimitExclusion(t *testing.T) {
	a := fixtureApp(t)
	var called bool
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		w.WriteHeader(500)
	}))
	defer cloudSrv.Close()

	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_only_code",
		Label:    "Only Code",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-test-code",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_only_code"}
	a.mu.Unlock()

	longCode := "  ```go\n  " + strings.Repeat("x", 8500) + "\n  ```"
	w := doAdminJSON(t, a, "POST", "/api/v1/translate", map[string]any{
		"text":        longCode,
		"source_lang": "en",
		"target_lang": "zh-CN",
	})
	if w.Code != 200 {
		t.Fatalf("expected long verbatim code block to succeed without hitting limit, got %d %s", w.Code, w.Body.String())
	}
	if called {
		t.Fatal("upstream must not be called for code-only input")
	}
	var resp TranslateResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.Segments) != 1 || resp.Segments[0].SourceKind != "verbatim" || resp.Segments[0].Translation != longCode {
		t.Fatalf("unexpected response for indented long code block: %+v", resp.Segments)
	}
}

func TestSegmentOCRLinesPreservesVerbatimFlag(t *testing.T) {
	// Boxless fallback path
	plainLines := []OCRLine{
		{Text: "Intro text"},
		{Text: "```py"},
		{Text: "  print(1)"},
		{Text: "```"},
		{Text: "After text"},
	}
	paras, _, _, _ := SegmentOCRLines(plainLines, 0, 0, false)
	if len(paras) != 3 {
		t.Fatalf("boxless expected 3 paragraphs, got %d: %+v", len(paras), paras)
	}
	if paras[0].Verbatim || !paras[1].Verbatim || paras[2].Verbatim {
		t.Fatalf("unexpected verbatim flags in boxless OCR: %+v", paras)
	}
	wantCode := "```py\nprint(1)\n```"
	if paras[1].Merged != wantCode {
		t.Fatalf("boxless code got %q, want %q", paras[1].Merged, wantCode)
	}

	// Boxed path with preserveLineBreaks=true
	boxedLines := []OCRLine{
		{Text: "Header", Box: makeRectBox(40, 20, 300, 40)},
		{Text: "```sh", Box: makeRectBox(40, 60, 200, 80)},
		{Text: "echo ok", Box: makeRectBox(40, 90, 240, 110)},
		{Text: "```", Box: makeRectBox(40, 120, 100, 140)},
	}
	bParas, _, _, _ := SegmentOCRLines(boxedLines, 400, 200, true)
	if len(bParas) != 2 {
		t.Fatalf("boxed preserveLineBreaks expected 2 paragraphs, got %d: %+v", len(bParas), bParas)
	}
	if bParas[0].Verbatim || !bParas[1].Verbatim {
		t.Fatalf("unexpected verbatim flags in boxed OCR: %+v", bParas)
	}
	if bParas[1].Box == nil {
		t.Fatal("expected union box on verbatim OCR paragraph")
	}

	// Boxed path with preserveLineBreaks=false (must not split fence on prevEndedShort/width cues)
	bParasSmart, _, _, _ := SegmentOCRLines(boxedLines, 400, 200, false)
	if len(bParasSmart) != 2 {
		t.Fatalf("boxed smart expected 2 paragraphs, got %d: %+v", len(bParasSmart), bParasSmart)
	}
	if bParasSmart[0].Verbatim || !bParasSmart[1].Verbatim {
		t.Fatalf("unexpected verbatim flags in boxed smart OCR: %+v", bParasSmart)
	}
	if bParasSmart[1].Merged != "```sh\necho ok\n```" {
		t.Fatalf("boxed smart code got %q", bParasSmart[1].Merged)
	}
}
