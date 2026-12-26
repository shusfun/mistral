package app

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestReproDecodeRejectsTrailingJSON(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:19820/api/v1/tasks/cancel", strings.NewReader(`{"id":"nope"}{"b":2}`))
	req.Host = "127.0.0.1:19820"
	req.Header.Set("Authorization", "Bearer "+a.token())
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	a.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for trailing JSON body, got %d: %s", rec.Code, rec.Body.String())
	}
}
