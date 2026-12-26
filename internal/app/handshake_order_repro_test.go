package app

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// 版本门禁必须排在 Host/Origin 校验与 CORS 之后：外来 Host 先拿 403，
// 浏览器扩展收到的 426 要带 CORS 头，否则扩展读不到错误体。
func TestHandshakeGateRunsAfterOriginAndCORS(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()

	t.Run("foreign_host_rejected_before_version_gate", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://evil.example/api/v1/status", nil)
		req.Host = "evil.example"
		req.Header.Set(headerClientAPIVersion, "0")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		assertHandshakeHeaders(t, w)
		if w.Code != http.StatusForbidden {
			t.Fatalf("expected 403 host_rejected before version gate, got %d %s", w.Code, w.Body.String())
		}
	})

	t.Run("extension_426_carries_cors", func(t *testing.T) {
		const origin = "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm"
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:19890/api/v1/translate", nil)
		req.Host = "127.0.0.1:19890"
		req.Header.Set("Origin", origin)
		req.Header.Set(headerClientAPIVersion, "0")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		assertHandshakeHeaders(t, w)
		if w.Code != http.StatusUpgradeRequired {
			t.Fatalf("expected 426, got %d %s", w.Code, w.Body.String())
		}
		if got := w.Header().Get("Access-Control-Allow-Origin"); got != origin {
			t.Fatalf("426 to extension must carry Access-Control-Allow-Origin=%q, got %q", origin, got)
		}
	})

	t.Run("explicit_negative_is_too_old_not_invalid", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:19890/api/v1/status", nil)
		req.Host = "127.0.0.1:19890"
		req.Header.Set(headerClientAPIVersion, "-1")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusUpgradeRequired {
			t.Fatalf("expected 426 for -1, got %d %s", w.Code, w.Body.String())
		}
	})
}
