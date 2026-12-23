package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestReleaseTranslationLimitsAndSyncSnapshot(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()
	call := func(path string, payload any, auth bool) *httptest.ResponseRecorder {
		b, _ := json.Marshal(payload)
		r := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:19820"+path, bytes.NewReader(b))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("traceparent", "00-11111111111111111111111111111111-2222222222222222-01")
		if auth {
			r.Header.Set("Authorization", "Bearer "+a.token())
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	for _, path := range []string{"/api/v1/translate", "/api/v1/translate/lookup", "/api/v1/translate/stream", "/api/v1/revisions"} {
		if w := call(path, map[string]any{}, false); w.Code != 401 {
			t.Fatalf("unauthorized %s: %d", path, w.Code)
		}
	}
	w := call("/api/v1/translate", map[string]any{"text": strings.Repeat("Paragraph.\n\n", 257)}, true)
	if w.Code != 400 || !strings.Contains(w.Body.String(), "translation_too_many_segments") {
		t.Fatalf("silently truncated (>256 paragraphs): %d %s", w.Code, w.Body.String())
	}
	w = call("/api/v1/translate", map[string]any{"text": strings.Repeat("paragraph\n", 257), "preserve_lines": true}, true)
	if w.Code != 400 || !strings.Contains(w.Body.String(), "translation_too_many_segments") {
		t.Fatalf("silently truncated (>256 preserve_lines): %d %s", w.Code, w.Body.String())
	}
	w = call("/api/v1/translate", map[string]any{"text": strings.Repeat("paragraph\n", 900)}, true)
	if w.Code != 400 || !strings.Contains(w.Body.String(), "translation_segment_too_long") {
		t.Fatalf("silently accepted oversized merged paragraph: %d %s", w.Code, w.Body.String())
	}
	w = call("/api/v1/revisions", map[string]any{"source": "release smoke", "translation": "发布冒烟", "source_lang": "auto", "target_lang": "zh-CN", "domain": "*"}, true)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	w = call("/api/v1/translate", map[string]any{"text": "release smoke", "routing": "local-only"}, true)
	if w.Code != 200 || !strings.Contains(w.Body.String(), "发布冒烟") {
		t.Fatalf("revision translate: %d %s", w.Code, w.Body.String())
	}
	if w.Header().Get("traceparent") != "00-11111111111111111111111111111111-2222222222222222-01" {
		t.Fatal("trace not propagated")
	}
	w = call("/api/v1/revisions/delete", map[string]any{"clear": true}, true)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if a.ensureTranslationStore().Status().Revisions != 0 {
		t.Fatal("deleted correction survived clear")
	}
}
