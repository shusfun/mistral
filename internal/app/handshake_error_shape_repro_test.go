package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

// 扩展按 data.error.code 解析错误（extension/src/manager-client.ts mapManagerErrorCode），
// 版本门禁的 426/400 必须与 fail() 同形 {"error":{"code":...}}，否则扩展读到 undefined。
func TestHandshakeErrorBodyMatchesFailShape(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()
	for _, tc := range []struct {
		header string
		status int
		code   string
	}{
		{"0", http.StatusUpgradeRequired, "client_api_too_old"},
		{"abc", http.StatusBadRequest, "invalid_client_api_version"},
	} {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:19890/api/v1/status", nil)
		req.Host = "127.0.0.1:19890"
		req.Header.Set(headerClientAPIVersion, tc.header)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != tc.status {
			t.Fatalf("%s: status %d %s", tc.header, w.Code, w.Body.String())
		}
		var body struct {
			Error struct {
				Code                string `json:"code"`
				ClientAPIVersion    *int   `json:"client_api_version"`
				ServerAPIVersion    *int   `json:"server_api_version"`
				MinClientAPIVersion *int   `json:"min_client_api_version"`
				ServerVersion       string `json:"server_version"`
			} `json:"error"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatalf("%s: body not fail-shaped: %v (%s)", tc.header, err, w.Body.String())
		}
		if body.Error.Code != tc.code {
			t.Fatalf("%s: error.code=%q want %q (%s)", tc.header, body.Error.Code, tc.code, w.Body.String())
		}
		if tc.status == http.StatusUpgradeRequired {
			if body.Error.ClientAPIVersion == nil || *body.Error.ClientAPIVersion != 0 ||
				body.Error.ServerAPIVersion == nil || *body.Error.ServerAPIVersion != clientAPIVersion ||
				body.Error.MinClientAPIVersion == nil || *body.Error.MinClientAPIVersion != minClientAPIVersion ||
				body.Error.ServerVersion != serverVersionTag() {
				t.Fatalf("426 error object missing version fields: %s", w.Body.String())
			}
		}
	}
}
