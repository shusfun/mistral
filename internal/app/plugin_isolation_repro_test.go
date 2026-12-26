package app

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestReproPluginModeBootstrapExchangeCode(t *testing.T) {
	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("app.New failed: %v", err)
	}
	defer a.Close()
	a.SetPluginMode(true)

	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	keyPath := filepath.Join(dir, "plugin-manage.key")
	keyBytes, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatalf("expected bootstrap key file %s: %v", keyPath, err)
	}
	key := strings.TrimSpace(string(keyBytes))
	if len(key) < 32 {
		t.Fatalf("bootstrap key too short: %d", len(key))
	}

	// Bootstrap key must NOT work on regular authenticated endpoints.
	statusReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/status", nil)
	statusReq.Header.Set("Authorization", "Bearer "+key)
	statusReq.Header.Set("X-Mistral-Bootstrap-Key", key)
	statusResp, err := srv.Client().Do(statusReq)
	if err != nil {
		t.Fatalf("status request failed: %v", err)
	}
	_ = statusResp.Body.Close()
	if statusResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("bootstrap key accessed /api/v1/status: got %d, want 401", statusResp.StatusCode)
	}

	// Bootstrap key MUST issue a single-use exchange code via POST /api/v1/session/code.
	codeReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/session/code", nil)
	codeReq.Header.Set("X-Mistral-Bootstrap-Key", key)
	codeResp, err := srv.Client().Do(codeReq)
	if err != nil {
		t.Fatalf("session/code request failed: %v", err)
	}
	defer codeResp.Body.Close()
	if codeResp.StatusCode != http.StatusOK {
		t.Fatalf("session/code status = %d, want 200", codeResp.StatusCode)
	}
	var payload struct {
		Code string `json:"code"`
		Path string `json:"path"`
	}
	if err := json.NewDecoder(codeResp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode session/code: %v", err)
	}
	if len(payload.Code) != 64 || payload.Path != "/manage/#exchange="+payload.Code {
		t.Fatalf("unexpected payload: %+v", payload)
	}

	// Exchange code once -> 200 + mistral_session cookie.
	body, _ := json.Marshal(map[string]string{"code": payload.Code})
	exResp, err := srv.Client().Post(srv.URL+"/api/v1/session/exchange", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("exchange failed: %v", err)
	}
	_ = exResp.Body.Close()
	if exResp.StatusCode != http.StatusOK {
		t.Fatalf("exchange status = %d, want 200", exResp.StatusCode)
	}
	var cookie *http.Cookie
	for _, c := range exResp.Cookies() {
		if c.Name == "mistral_session" {
			cookie = c
		}
	}
	if cookie == nil || cookie.Value == "" {
		t.Fatal("expected mistral_session cookie after exchange")
	}

	// Replay same code -> 401.
	exResp2, err := srv.Client().Post(srv.URL+"/api/v1/session/exchange", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("replay exchange failed: %v", err)
	}
	_ = exResp2.Body.Close()
	if exResp2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("replayed code status = %d, want 401", exResp2.StatusCode)
	}

	// Close removes ephemeral bootstrap key.
	a.Close()
	if _, err := os.Stat(keyPath); !os.IsNotExist(err) {
		t.Fatalf("expected bootstrap key removed on Close, stat err = %v", err)
	}
}

func TestReproPluginModeIsolationAndGuards(t *testing.T) {
	fakeProfile := t.TempDir()
	t.Setenv("APPDATA", fakeProfile)
	t.Setenv("LOCALAPPDATA", fakeProfile)
	t.Setenv("HOME", fakeProfile)
	legacyDir := filepath.Join(fakeProfile, "mistral-gui")
	if err := os.MkdirAll(legacyDir, 0700); err != nil {
		t.Fatalf("mkdir legacy: %v", err)
	}
	if err := os.WriteFile(filepath.Join(legacyDir, "sentinel.txt"), []byte("keep"), 0600); err != nil {
		t.Fatalf("write legacy sentinel: %v", err)
	}

	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("app.New failed: %v", err)
	}
	defer a.Close()
	a.SetPluginMode(true)
	h := a.Handler()

	// R-04: launch_at_login rejected (use false so unfixed code would not leave a bogus Run entry).
	t.Run("blocks launch_at_login", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41005/api/v1/settings", strings.NewReader(`{"launch_at_login":false}`))
		req.Host = "127.0.0.1:41005"
		req.Header.Set("Authorization", "Bearer "+a.token())
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		if rr.Code != http.StatusConflict || !strings.Contains(rr.Body.String(), "plugin_managed_lifecycle") {
			t.Fatalf("status=%d body=%s, want 409 plugin_managed_lifecycle", rr.Code, rr.Body.String())
		}
	})

	// R-04: extension open-dir rejected and directory does not fall back to standalone dir.
	t.Run("blocks extension open-dir and fallback dir", func(t *testing.T) {
		if extDir := a.ExtensionDirectory(); extDir != "" {
			t.Fatalf("ExtensionDirectory() in plugin mode = %q, want empty", extDir)
		}
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41005/api/v1/extension/open-dir", nil)
		req.Host = "127.0.0.1:41005"
		req.Header.Set("Authorization", "Bearer "+a.token())
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		if rr.Code != http.StatusConflict || !strings.Contains(rr.Body.String(), "plugin_managed_extension") {
			t.Fatalf("status=%d body=%s, want 409 plugin_managed_extension", rr.Code, rr.Body.String())
		}
	})

	// R-04: legacy storage status and cleanup rejected.
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodGet, "/api/v1/storage/legacy", ""},
		{http.MethodPost, "/api/v1/storage/legacy/cleanup", `{"confirm":true}`},
	} {
		t.Run("blocks "+tc.path, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, "http://127.0.0.1:41005"+tc.path, strings.NewReader(tc.body))
			req.Host = "127.0.0.1:41005"
			req.Header.Set("Authorization", "Bearer "+a.token())
			rr := httptest.NewRecorder()
			h.ServeHTTP(rr, req)
			if rr.Code != http.StatusConflict || !strings.Contains(rr.Body.String(), "plugin_managed_storage") {
				t.Fatalf("status=%d body=%s, want 409 plugin_managed_storage", rr.Code, rr.Body.String())
			}
		})
	}

	// Verify sentinel legacy directory was never touched.
	if _, err := os.Stat(filepath.Join(legacyDir, "sentinel.txt")); err != nil {
		t.Fatalf("legacy sentinel file was disturbed: %v", err)
	}

	// R-04 & R-06: status includes plugin_mode:true and endpoint reflects r.Host behind WakeProxy.
	t.Run("status plugin_mode and wakeproxy endpoint", func(t *testing.T) {
		a.addr = "127.0.0.1:59999"
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:41005/api/v1/status", nil)
		req.Host = "127.0.0.1:41005"
		req.Header.Set("Authorization", "Bearer "+a.token())
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		if rr.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
		}
		var out map[string]any
		if err := json.Unmarshal(rr.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if out["plugin_mode"] != true {
			t.Fatalf("plugin_mode = %v, want true", out["plugin_mode"])
		}
		if out["endpoint"] != "http://127.0.0.1:41005" {
			t.Fatalf("endpoint = %v, want http://127.0.0.1:41005", out["endpoint"])
		}
		ext, _ := out["extension"].(map[string]any)
		if extDir, _ := ext["directory"].(string); extDir != "" {
			t.Fatalf("status.extension.directory = %q, want empty in plugin mode", extDir)
		}
	})

	// R-11: UpdateManifest guarded in plugin mode.
	t.Run("UpdateManifest blocked in plugin mode", func(t *testing.T) {
		_, err := a.UpdateManifest(context.Background())
		if err == nil || err.Error() != "plugin_managed_updates" {
			t.Fatalf("UpdateManifest err = %v, want plugin_managed_updates", err)
		}
	})
}

func TestReproBusyOperationBlocksIdleAndHealthzReportsBusy(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatalf("app.New failed: %v", err)
	}
	defer a.Close()
	a.SetPluginMode(true)

	a.mu.Lock()
	a.config.IdleMinutes = 5
	a.engine = &engineProcess{}
	a.state.State = "running"
	a.state.Active = 0
	a.lastUse = time.Now().Add(-30 * time.Minute)
	a.operations = append(a.operations, Operation{
		ID:        "dl-1",
		Kind:      "install",
		State:     "running",
		UpdatedAt: time.Now().UTC(),
	})
	idleWithOp := a.isIdle()
	a.engine = nil
	a.mu.Unlock()

	if idleWithOp {
		t.Fatal("expected isIdle() == false while a download/install operation is running")
	}

	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:41005/healthz", nil)
	req.Host = "127.0.0.1:41005"
	rr := httptest.NewRecorder()
	a.Handler().ServeHTTP(rr, req)
	var health map[string]any
	if err := json.Unmarshal(rr.Body.Bytes(), &health); err != nil {
		t.Fatalf("decode healthz: %v", err)
	}
	if health["busy"] != true {
		t.Fatalf("healthz.busy = %v, want true while operation is running", health["busy"])
	}
}
