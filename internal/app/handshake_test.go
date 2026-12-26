package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

func assertHandshakeHeaders(t *testing.T, w *httptest.ResponseRecorder) {
	t.Helper()
	ver := w.Header().Get(headerServerVersion)
	if !strings.HasPrefix(ver, "v") || len(ver) < 2 {
		t.Fatalf("expected %s starting with v, got %q", headerServerVersion, ver)
	}
	if ver != serverVersionTag() {
		t.Fatalf("expected %s=%q, got %q", headerServerVersion, serverVersionTag(), ver)
	}
	apiVer := w.Header().Get(headerServerAPIVersion)
	wantAPIVer := strconv.Itoa(clientAPIVersion)
	if apiVer != wantAPIVer {
		t.Fatalf("expected %s=%q, got %q", headerServerAPIVersion, wantAPIVer, apiVer)
	}
}

func TestHandshakeMiddlewareAndCORS(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()
	token := a.token()

	t.Run("api_version_0_returns_426", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:19890/api/v1/status", nil)
		req.Host = "127.0.0.1:19890"
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set(headerClientAPIVersion, "0")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)

		assertHandshakeHeaders(t, w)
		if w.Code != http.StatusUpgradeRequired {
			t.Fatalf("expected 426, got %d %s", w.Code, w.Body.String())
		}
		if ct := w.Header().Get("Content-Type"); !strings.Contains(ct, "application/json") {
			t.Fatalf("expected application/json Content-Type, got %q", ct)
		}
		var body map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatalf("invalid json: %v (%s)", err, w.Body.String())
		}
		if errField(body, "code") != "client_api_too_old" {
			t.Fatalf("expected error=client_api_too_old, got %+v", body)
		}
		if errField(body, "client_api_version") != float64(0) {
			t.Fatalf("expected client_api_version=0, got %+v", body)
		}
		if errField(body, "server_api_version") != float64(clientAPIVersion) {
			t.Fatalf("expected server_api_version=%d, got %+v", clientAPIVersion, body)
		}
		if errField(body, "min_client_api_version") != float64(minClientAPIVersion) {
			t.Fatalf("expected min_client_api_version=%d, got %+v", minClientAPIVersion, body)
		}
		if errField(body, "server_version") != serverVersionTag() {
			t.Fatalf("expected server_version=%q, got %+v", serverVersionTag(), body)
		}
	})

	t.Run("negative_api_version_returns_426", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:19890/api/v1/status", nil)
		req.Host = "127.0.0.1:19890"
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set(headerClientAPIVersion, "-1")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)

		assertHandshakeHeaders(t, w)
		if w.Code != http.StatusUpgradeRequired {
			t.Fatalf("expected 426 for -1, got %d %s", w.Code, w.Body.String())
		}
		var body map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if errField(body, "code") != "client_api_too_old" || errField(body, "client_api_version") != float64(-1) {
			t.Fatalf("unexpected body for -1: %+v", body)
		}
	})

	t.Run("missing_and_blank_api_version_allowed", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			set  bool
			val  string
		}{
			{name: "missing", set: false},
			{name: "empty", set: true, val: ""},
			{name: "whitespace", set: true, val: "   "},
		} {
			req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:19890/api/v1/status", nil)
			req.Host = "127.0.0.1:19890"
			req.Header.Set("Authorization", "Bearer "+token)
			if tc.set {
				req.Header.Set(headerClientAPIVersion, tc.val)
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			assertHandshakeHeaders(t, w)
			if w.Code != http.StatusOK {
				t.Fatalf("%s: expected 200, got %d %s", tc.name, w.Code, w.Body.String())
			}
		}
	})

	t.Run("api_version_1_allowed", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:19890/api/v1/status", nil)
		req.Host = "127.0.0.1:19890"
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set(headerClientAPIVersion, "1")
		req.Header.Set(headerClientType, "t3_powertools")
		req.Header.Set(headerClientVersion, "1.2.3")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)

		assertHandshakeHeaders(t, w)
		if w.Code != http.StatusOK {
			t.Fatalf("expected 200 for api_version=1, got %d %s", w.Code, w.Body.String())
		}
	})

	t.Run("invalid_api_version_returns_400", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:19890/api/v1/status", nil)
		req.Host = "127.0.0.1:19890"
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set(headerClientAPIVersion, "abc")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)

		assertHandshakeHeaders(t, w)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("expected 400, got %d %s", w.Code, w.Body.String())
		}
		var body map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if errField(body, "code") != "invalid_client_api_version" {
			t.Fatalf("expected error=invalid_client_api_version, got %+v", body)
		}
	})

	t.Run("healthz_exempt_and_exposes_features", func(t *testing.T) {
		for _, ver := range []string{"0", "abc"} {
			req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:19890/healthz", nil)
			req.Host = "127.0.0.1:19890"
			req.Header.Set(headerClientAPIVersion, ver)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)

			assertHandshakeHeaders(t, w)
			if w.Code != http.StatusOK && w.Code != http.StatusServiceUnavailable {
				t.Fatalf("healthz with %q: expected 200 or 503, got %d %s", ver, w.Code, w.Body.String())
			}
			var body struct {
				Features []string `json:"features"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			want := []string{"handshake_v1", "pairing_reauth", "clients_api"}
			if !reflect.DeepEqual(body.Features, want) {
				t.Fatalf("healthz features=%v, want %v", body.Features, want)
			}
		}
	})

	t.Run("host_rejected_403_still_carries_headers", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://evil.example/api/v1/status", nil)
		req.Host = "evil.example"
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)

		assertHandshakeHeaders(t, w)
		if w.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for evil.example, got %d %s", w.Code, w.Body.String())
		}
	})

	t.Run("options_preflight_exempt_and_cors_headers", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodOptions, "http://127.0.0.1:19890/api/v1/status", nil)
		req.Host = "127.0.0.1:19890"
		req.Header.Set("Origin", "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm")
		req.Header.Set(headerClientAPIVersion, "0")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)

		assertHandshakeHeaders(t, w)
		if w.Code != http.StatusNoContent {
			t.Fatalf("expected 204 for extension OPTIONS preflight, got %d %s", w.Code, w.Body.String())
		}
		allow := w.Header().Get("Access-Control-Allow-Headers")
		if !strings.Contains(allow, headerClientAPIVersion) {
			t.Fatalf("Access-Control-Allow-Headers missing %s: %q", headerClientAPIVersion, allow)
		}
		expose := w.Header().Get("Access-Control-Expose-Headers")
		if !strings.Contains(expose, headerServerVersion) {
			t.Fatalf("Access-Control-Expose-Headers missing %s: %q", headerServerVersion, expose)
		}
		if !strings.Contains(expose, headerServerAPIVersion) {
			t.Fatalf("Access-Control-Expose-Headers missing %s: %q", headerServerAPIVersion, expose)
		}
	})
}

func TestHandshakeHelpersAndWiringGuard(t *testing.T) {
	origVersion := Version
	defer func() { Version = origVersion }()

	Version = "0.2.12"
	if got := serverVersionTag(); got != "v0.2.12" {
		t.Fatalf("expected v0.2.12 without double v, got %q", got)
	}
	Version = "v0.2.12"
	if got := serverVersionTag(); got != "v0.2.12" {
		t.Fatalf("expected v0.2.12, got %q", got)
	}

	f1 := serverFeatures()
	want := []string{"handshake_v1", "pairing_reauth", "clients_api"}
	if !reflect.DeepEqual(f1, want) {
		t.Fatalf("serverFeatures()=%v, want %v", f1, want)
	}
	f1[0] = "mutated"
	f2 := serverFeatures()
	if !reflect.DeepEqual(f2, want) {
		t.Fatalf("serverFeatures() must return fresh slice each call, got %v", f2)
	}

	req := httptest.NewRequest(http.MethodGet, "/api/v1/status", nil)
	req.Header.Set(headerClientType, " t3_powertools ")
	req.Header.Set(headerClientVersion, " 2.0.0 ")
	ct, cv, ver, explicit, _ := clientHandshakeFromRequest(req)
	if ct != "t3_powertools" || cv != "2.0.0" || ver != 1 || explicit {
		t.Fatalf("unexpected default clientHandshakeFromRequest: %q %q %d %v", ct, cv, ver, explicit)
	}

	req.Header.Set(headerClientAPIVersion, "3")
	_, _, ver, explicit, _ = clientHandshakeFromRequest(req)
	if ver != 3 || !explicit {
		t.Fatalf("expected ver=3 explicit=true, got %d %v", ver, explicit)
	}

	src, err := os.ReadFile("http.go")
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(string(src), "handshakeMiddleware"); n != 1 {
		t.Fatalf("expected handshakeMiddleware to appear exactly once in http.go, got %d", n)
	}
}

// errField 读 fail() 同形错误体 {"error":{...}} 里的字段。
func errField(body map[string]any, key string) any {
	obj, _ := body["error"].(map[string]any)
	return obj[key]
}
