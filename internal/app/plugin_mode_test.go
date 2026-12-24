package app

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPluginModeBlocksSelfUpdateEndpoints(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatalf("app.New failed: %v", err)
	}
	defer a.Close()
	a.SetPluginMode(true)

	h := a.Handler()
	for _, path := range []string{"/api/v1/update/check", "/api/v1/update/install"} {
		t.Run(path, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:19820"+path, nil)
			req.Header.Set("Authorization", "Bearer "+a.token())
			req.Host = "127.0.0.1:19820"
			rr := httptest.NewRecorder()
			h.ServeHTTP(rr, req)
			if rr.Code != http.StatusConflict {
				t.Fatalf("status = %d, want %d, body=%s", rr.Code, http.StatusConflict, rr.Body.String())
			}
			if !strings.Contains(rr.Body.String(), "plugin_managed_updates") {
				t.Fatalf("body = %s, want plugin_managed_updates", rr.Body.String())
			}
		})
	}
}
