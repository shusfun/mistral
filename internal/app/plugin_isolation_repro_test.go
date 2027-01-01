package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestReproPluginModeSingleAdminCredentialAndRemovedEndpoints(t *testing.T) {
	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("app.New failed: %v", err)
	}
	defer a.Close()

	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	if _, err := os.Stat(filepath.Join(dir, "plugin-manage.key")); !os.IsNotExist(err) {
		t.Fatalf("unexpected plugin-manage.key file, stat err = %v", err)
	}

	tok, err := CtlAdminToken(dir)
	if err != nil || strings.TrimSpace(tok) == "" {
		t.Fatalf("CtlAdminToken failed: %v", err)
	}

	statusReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/status", nil)
	statusReq.Header.Set("Authorization", "Bearer "+tok)
	statusResp, err := srv.Client().Do(statusReq)
	if err != nil {
		t.Fatalf("status request failed: %v", err)
	}
	_ = statusResp.Body.Close()
	if statusResp.StatusCode != http.StatusOK {
		t.Fatalf("status with plugin admin token = %d, want 200", statusResp.StatusCode)
	}

	// Removed standalone/browser-jump/legacy/web-shell endpoints must not exist (401 unauth, 404 auth).
	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "/"},
		{http.MethodGet, "/manage"},
		{http.MethodGet, "/manage/"},
		{http.MethodPost, "/api/v1/session"},
		{http.MethodPost, "/api/v1/session/code"},
		{http.MethodPost, "/api/v1/session/exchange"},
		{http.MethodPost, "/api/v1/manager/show"},
		{http.MethodPost, "/api/v1/extension/open-dir"},
		{http.MethodGet, "/api/v1/storage/legacy"},
		{http.MethodPost, "/api/v1/storage/legacy/cleanup"},
		{http.MethodPost, "/api/v1/update/check"},
		{http.MethodPost, "/api/v1/update/install"},
		{http.MethodPost, "/api/v1/update/restart"},
		{http.MethodPost, "/api/v1/runtime/select"},
	} {
		req, _ := http.NewRequest(tc.method, srv.URL+tc.path, nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("%s %s failed: %v", tc.method, tc.path, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("removed endpoint %s %s = %d, want 404", tc.method, tc.path, resp.StatusCode)
		}
	}

	// status includes plugin_mode:true and endpoint reflects r.Host behind WakeProxy.
	a.addr = "127.0.0.1:59999"
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:41005/api/v1/status", nil)
	req.Host = "127.0.0.1:41005"
	req.Header.Set("Authorization", "Bearer "+a.token())
	rr := httptest.NewRecorder()
	a.Handler().ServeHTTP(rr, req)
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
}

func TestReproBusyOperationBlocksIdleAndHealthzReportsBusy(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatalf("app.New failed: %v", err)
	}
	defer a.Close()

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
