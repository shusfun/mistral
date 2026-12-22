package app

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestKeepsOriginalOnlyForTermsAndIdentifiers(t *testing.T) {
	kept := []string{
		"Rust",
		"Service Worker API",
		"Background Fetch API",
		"Cookie Store API",
		"fetch()",
		"RequestInit.mode",
		"std::vec::Vec",
		"snake_case_name",
		"rafaelc__",
		"(caranddriver.com)",
		"__QY0__GitHub__QY1__ · __QY2__Node.js__QY3__",
		"--max-seqs",
		"v0.9.5",
	}
	for _, s := range kept {
		if s != "v0.9.5" && !keepsOriginal(s, nil) {
			t.Errorf("%q should be kept as written", s)
		}
	}
	translated := []string{
		"Translation",
		"Applications",
		"Using the Fetch API",
		"This is the main source code repository for Rust.",
		"Go to settings",
		"See e.g. the U.S. example",
		"2024",
	}
	for _, s := range translated {
		if keepsOriginal(s, nil) {
			t.Errorf("%q should still be translated", s)
		}
	}
	if !keepsOriginal("Qingyi", []string{"Qingyi"}) || keepsOriginal("Qingyi", nil) {
		t.Error("custom terms must be honoured only when configured")
	}
}

func TestShieldTermsRoundTripAndLimits(t *testing.T) {
	src := "This is the main source code repository for Rust, hosted on GitHub; call fetch() first."
	shielded, terms := shieldTerms(src, nil)
	if len(terms) != 3 || strings.Contains(shielded, "Rust") || strings.Contains(shielded, "GitHub") || strings.Contains(shielded, "fetch()") {
		t.Fatalf("terms were not shielded: %q %v", shielded, terms)
	}
	if out, joined := shieldTerms("Call the GitHub API from JavaScript.", nil); len(joined) != 2 || joined[0] != "GitHub API" || out != "Call the __QY9000__ from __QY9001__." {
		t.Fatalf("adjacent terms must share one placeholder: %q %v", out, joined)
	}
	moved := "调用 __QY9002__ 之前，这是托管在 __QY9001__ 上的 __QY9000__ 主仓库。"
	if !ValidTranslatedSegment(shielded, moved) {
		t.Fatal("term placeholders may move with the sentence")
	}
	if got := unshieldTerms(moved, terms); got != "调用 fetch() 之前，这是托管在 GitHub 上的 Rust 主仓库。" {
		t.Fatalf("unexpected restore: %q", got)
	}
	if !ValidTranslatedSegment(shielded, moved+" __QY9000__ 也在这里。") {
		t.Fatal("a term placeholder may repeat")
	}
	if ValidTranslatedSegment(shielded, "这是 __QY9000__ 的主仓库。") {
		t.Fatal("a dropped term placeholder must fail validation")
	}
	if ValidTranslatedSegment("__QY0__a__QY1__b __QY9000__", "__QY1__甲__QY0__乙 __QY9000__") {
		t.Fatal("inline-markup placeholders must keep their order")
	}
	many := strings.Repeat("Rust and ", 13) + "more."
	if out, terms := shieldTerms(many, nil); out != many || terms != nil {
		t.Fatal("segments with too many placeholders are sent unshielded")
	}
	if out, terms := shieldTerms("Rustacean rusty Rust2", nil); terms != nil || out != "Rustacean rusty Rust2" {
		t.Fatalf("terms must match whole words only: %q %v", out, terms)
	}
}

func TestLookupAndStreamAnswerTermSegmentsWithoutTheModel(t *testing.T) {
	a := fixtureApp(t)
	h := a.Handler()
	post := func(path string, body any) *httptest.ResponseRecorder {
		payload, _ := json.Marshal(body)
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820"+path, bytes.NewReader(payload))
		req.Host = "127.0.0.1:19820"
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		return w
	}
	if w := post("/api/v1/settings", map[string]any{"protected_terms": []string{" Qingyi ", "", "Qingyi"}}); w.Code != 200 {
		t.Fatalf("settings failed: %d %s", w.Code, w.Body.String())
	}
	if got := a.customProtectedTerms(); len(got) != 1 || got[0] != "Qingyi" {
		t.Fatalf("custom terms were not cleaned: %v", got)
	}
	w := post("/api/v1/translate/lookup", map[string]any{"warmup": false, "items": []map[string]any{
		{"source": "Service Worker API", "source_lang": "en", "target_lang": "zh-CN", "domain": "https://a.example"},
		{"source": "Qingyi", "source_lang": "en", "target_lang": "zh-CN", "domain": "https://a.example"},
		{"source": "A plain sentence.", "source_lang": "en", "target_lang": "zh-CN", "domain": "https://a.example"},
	}})
	var lk struct {
		Translations []*string `json:"translations"`
		Sources      []string  `json:"sources"`
		Hits         int       `json:"hits"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &lk)
	if w.Code != 200 || lk.Hits != 2 || lk.Translations[0] == nil || *lk.Translations[0] != "Service Worker API" || lk.Sources[1] != "term" || lk.Translations[2] != nil {
		t.Fatalf("unexpected lookup: %d %s", w.Code, w.Body.String())
	}
	if a.stateSnapshot().State != "stopped" {
		t.Fatal("term-only lookups must not start the model")
	}
	w = post("/api/v1/translate/stream", map[string]any{"source_lang": "en", "target_lang": "zh-CN", "domain": "https://a.example", "routing": "local-only",
		"segments": []map[string]any{{"index": 0, "source": "RequestInit.mode", "priority": 0}}})
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"source_kind":"term"`) || !strings.Contains(w.Body.String(), `"translation":"RequestInit.mode"`) || a.stateSnapshot().State != "stopped" {
		t.Fatalf("unexpected stream: %d %s state=%s", w.Code, w.Body.String(), a.stateSnapshot().State)
	}
	w = post("/api/v1/translate/stream", map[string]any{"source_lang": "en", "target_lang": "zh-CN", "domain": "https://a.example", "routing": "local-only",
		"segments": []map[string]any{{"index": 0, "source": "Install Rust first.", "priority": 0}}})
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"translation":"你好 Rust"`) || !strings.Contains(w.Body.String(), `"completed":1,"failed":0`) {
		t.Fatalf("in-sentence term was not kept: %d %s", w.Code, w.Body.String())
	}
	w = post("/api/v1/translate/stream", map[string]any{"source_lang": "en", "target_lang": "zh-CN", "domain": "https://a.example", "routing": "local-only",
		"segments": []map[string]any{{"index": 0, "source": "Please drop-terms when installing Docker here.", "priority": 0}}})
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"translation":"你好"`) || !strings.Contains(w.Body.String(), `"completed":1,"failed":0`) {
		t.Fatalf("a lost term placeholder must fall back to a plain translation: %d %s", w.Code, w.Body.String())
	}
}
