package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestG2CloudIdentifiersSingleCallNoPlaceholder(t *testing.T) {
	a := fixtureApp(t)
	var calls atomic.Int32
	var seenPrompt string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var req struct {
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if len(req.Messages) > 0 {
			seenPrompt = req.Messages[0].Content
		}
		w.Header().Set("Content-Type", "application/json")
		// Returns identifiers verbatim (NOT __QY9xxx__), plus inline placeholder {{user}} preserved.
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"请在 Rust 和 GitHub 中检查 foo_bar、camelCaseVal、RequestInit.mode、fetch() 与 {{user}}。"}}],"usage":{"prompt_tokens":25,"completion_tokens":15}}`))
	}))
	defer srv.Close()

	ch := Channel{
		ID:       "ch_ident",
		Label:    "Ident Cloud",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  srv.URL,
		APIKey:   "sk-g2-ident",
		Model:    "gpt-ident",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}

	// Segment containing 6 identifiers/protected terms + 1 real inline placeholder {{user}}.
	src := "Please inspect foo_bar, camelCaseVal, RequestInit.mode, fetch(), Rust, and GitHub for {{user}}."
	got, _, err := a.translateViaChannel(context.Background(), ch, "", src, "zh-CN", "")
	if err != nil {
		t.Fatalf("translateViaChannel failed: %v", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected exactly 1 cloud call without term_fallback, got %d", calls.Load())
	}
	if strings.Contains(seenPrompt, "__QY9") {
		t.Fatalf("cloud prompt must NOT replace identifiers/terms with __QY9xxx__ placeholders: %q", seenPrompt)
	}
	if !strings.Contains(seenPrompt, "保留代码、标识符、路径") {
		t.Fatalf("cloud prompt should instruct keeping code/identifiers/paths verbatim: %q", seenPrompt)
	}
	if !strings.Contains(seenPrompt, "Rust") || !strings.Contains(seenPrompt, "GitHub") {
		t.Fatalf("cloud prompt should list matched protected terms: %q", seenPrompt)
	}
	for _, id := range []string{"foo_bar", "camelCaseVal", "RequestInit.mode", "fetch()", "Rust", "GitHub", "{{user}}"} {
		if !strings.Contains(got, id) {
			t.Errorf("translated output missing %q: %q", id, got)
		}
	}

	// Local model MUST still use placeholder shielding for terms/identifiers.
	localShielded, localTerms := shieldTerms("Install Rust and call fetch() first.", nil)
	if len(localTerms) != 2 || !strings.Contains(localShielded, "__QY9000__") {
		t.Fatalf("local shielding must remain active: %q %v", localShielded, localTerms)
	}
}
