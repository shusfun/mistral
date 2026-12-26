package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// TestNormalizeLLMBaseURLVersionedAndGeminiFullPath 验证 #7。
func TestNormalizeLLMBaseURLVersionedAndGeminiFullPath(t *testing.T) {
	cases := []struct {
		in       string
		wantBase string
		wantChat string
		wantGem  string
	}{
		{
			in:       "https://api.example.com/v1beta/openai",
			wantBase: "https://api.example.com/v1beta/openai",
			wantChat: "https://api.example.com/v1beta/openai/chat/completions",
			wantGem:  "https://api.example.com/v1beta/openai/models/gemini-2.5-flash:generateContent",
		},
		{
			in:       "https://api.example.com/v1beta/openai/chat/completions",
			wantBase: "https://api.example.com/v1beta/openai",
			wantChat: "https://api.example.com/v1beta/openai/chat/completions",
			wantGem:  "https://api.example.com/v1beta/openai/models/gemini-2.5-flash:generateContent",
		},
		{
			in:       "https://api.example.com/api/v3",
			wantBase: "https://api.example.com/api/v3",
			wantChat: "https://api.example.com/api/v3/chat/completions",
			wantGem:  "https://api.example.com/api/v3/models/gemini-2.5-flash:generateContent",
		},
		{
			in:       "https://api.example.com/api/paas/v4/chat/completions",
			wantBase: "https://api.example.com/api/paas/v4",
			wantChat: "https://api.example.com/api/paas/v4/chat/completions",
			wantGem:  "https://api.example.com/api/paas/v4/models/gemini-2.5-flash:generateContent",
		},
		{
			in:       "https://api.example.com/v1beta/models/gemini-2.5-flash:generateContent",
			wantBase: "https://api.example.com",
			wantChat: "https://api.example.com/v1/chat/completions",
			wantGem:  "https://api.example.com/v1beta/models/gemini-2.5-flash:generateContent",
		},
		{
			in:       "https://api.example.com/custom/v1beta/models/gemini-2.5-pro:generateContent",
			wantBase: "https://api.example.com/custom",
			wantChat: "https://api.example.com/custom/v1/chat/completions",
			wantGem:  "https://api.example.com/custom/v1beta/models/gemini-2.5-flash:generateContent",
		},
	}
	for _, tc := range cases {
		got, _, err := NormalizeLLMBaseURL(tc.in)
		if err != nil || got != tc.wantBase {
			t.Fatalf("NormalizeLLMBaseURL(%q) = (%q, %v), want %q", tc.in, got, err, tc.wantBase)
		}
	}
	// 验证真实请求路径：带版本段的基址不重复拼 /v1，完整 Gemini 路径规范化回基址。
	var lastPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastPath = r.URL.Path
		w.WriteHeader(200)
		if strings.HasSuffix(r.URL.Path, ":generateContent") {
			_, _ = w.Write([]byte(`{"candidates":[{"content":{"parts":[{"text":"你好"}]}}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"你好"}}]}`))
	}))
	defer srv.Close()
	for _, tc := range []struct {
		rawURL   string
		proto    string
		model    string
		wantPath string
	}{
		{srv.URL + "/v1beta/openai", "openai_chat", "m", "/v1beta/openai/chat/completions"},
		{srv.URL + "/api/v3", "openai_chat", "m", "/api/v3/chat/completions"},
		{srv.URL + "/api/paas/v4/chat/completions", "openai_chat", "m", "/api/paas/v4/chat/completions"},
		{srv.URL + "/v1beta/models/gemini-2.5-flash:generateContent", "gemini", "gemini-2.5-flash", "/v1beta/models/gemini-2.5-flash:generateContent"},
	} {
		norm, _, err := NormalizeLLMBaseURL(tc.rawURL)
		if err != nil {
			t.Fatalf("NormalizeLLMBaseURL(%q) err=%v", tc.rawURL, err)
		}
		lastPath = ""
		if _, err := callLLMProtocolOnce(context.Background(), tc.proto, norm, "sk-1", tc.model, "Hello", "zh-CN", "", defaultChannelParams()); err != nil {
			t.Fatalf("callLLMProtocolOnce(%q, %q) err=%v", tc.rawURL, tc.proto, err)
		}
		if lastPath != tc.wantPath {
			t.Fatalf("request path for %q = %q, want %q", tc.rawURL, lastPath, tc.wantPath)
		}
	}
}

// TestResolveDeepLEndpointLoopbackAndStripQuery 验证 #8。
func TestResolveDeepLEndpointLoopbackAndStripQuery(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"http://[::1]:8080", "http://[::1]:8080/v2/translate"},
		{"http://LOCALHOST:8080/v2", "http://LOCALHOST:8080/v2/translate"},
		{"http://127.0.0.2:8080/v2/translate?auth_key=secret#frag", "http://127.0.0.2:8080/v2/translate"},
		{"https://deepl.example.com/v2?token=abc#x", "https://deepl.example.com/v2/translate"},
	}
	for _, tc := range cases {
		got, err := ResolveDeepLEndpoint(tc.in, "")
		if err != nil || got != tc.want {
			t.Fatalf("ResolveDeepLEndpoint(%q) = (%q, %v), want %q", tc.in, got, err, tc.want)
		}
	}
}

// TestDeepLUnsupportedLangAndAuthRejected 验证 #10、#17。
func TestDeepLUnsupportedLangAndAuthRejected(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(403)
		_, _ = w.Write([]byte(`{"message":"bad deepl key dl-secret-123"}`))
	}))
	defer srv.Close()

	// 不支持的目标语言 -> deepl_unsupported_lang
	if _, err := callDeepLSingle(context.Background(), srv.URL, "dl-secret-123", "Hello", "pt-BR", ""); err == nil || err.Error() != "deepl_unsupported_lang" {
		t.Fatalf("expected deepl_unsupported_lang, got %v", err)
	}
	// 已填 Key 但上游返回 403 -> deepl_auth_rejected 且擦除 Key
	if _, err := callDeepLSingle(context.Background(), srv.URL, "dl-secret-123", "Hello", "zh-CN", ""); err == nil || err.Error() != "deepl_auth_rejected" {
		t.Fatalf("expected deepl_auth_rejected, got %v", err)
	} else if pe, ok := err.(*protocolHTTPError); ok && strings.Contains(pe.BodySnippet, "dl-secret-123") {
		t.Fatalf("deepl error snippet leaked secret: %s", pe.BodySnippet)
	}
}

// TestNarrowedThinkingRetryAndModelNotFoundNoFallback 验证 #11。
func TestNarrowedThinkingRetryAndModelNotFoundNoFallback(t *testing.T) {
	var respHits, gemHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/responses":
			respHits.Add(1)
			w.WriteHeader(400)
			_, _ = w.Write([]byte(`{"error":"temperature out of range"}`))
		case "/v1beta/models/g:generateContent":
			gemHits.Add(1)
			w.WriteHeader(400)
			_, _ = w.Write([]byte(`{"error":"quota exhausted"}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	if _, err := callOpenAIResponses(context.Background(), srv.URL+"/v1/responses", "sk-1", "m", TranslationPrompt{User: "Hello"}, "Hello", "", llmCallOptions{maxTokens: 128, disableThinking: true}); err == nil {
		t.Fatal("expected 400 error")
	}
	if respHits.Load() != 1 {
		t.Fatalf("unrelated 400 must not trigger reasoning retry, got %d requests", respHits.Load())
	}
	if _, err := callGeminiGenerate(context.Background(), srv.URL+"/v1beta/models/g:generateContent", "sk-1", TranslationPrompt{User: "Hello"}, "Hello", "", llmCallOptions{maxTokens: 128, disableThinking: true}); err == nil {
		t.Fatal("expected 400 error")
	}
	if gemHits.Load() != 1 {
		t.Fatalf("unrelated 400 must not trigger thinking retry, got %d requests", gemHits.Load())
	}

	// 模型不存在不能触发跨协议回退。
	for _, pe := range []*protocolHTTPError{
		{StatusCode: 400, BodySnippet: `{"error":{"message":"unknown model: foo"}}`},
		{StatusCode: 400, BodySnippet: `{"error":{"message":"The model gpt-999 does not exist","code":"model_not_found"}}`},
		{StatusCode: 404, BodySnippet: `{"error":{"message":"model 'claude-missing' not found"}}`},
	} {
		if pe.shouldFallbackProtocol() {
			t.Fatalf("model-not-found error must not fallback protocol: %+v", pe)
		}
	}
}
