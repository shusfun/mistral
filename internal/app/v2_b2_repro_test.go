package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/catalog"
)

type fakeDesktopUpdateCheck struct {
	ready   bool
	result  any
	err     error
	lastReq bool
}

func (f *fakeDesktopUpdateCheck) Ready() bool                              { return f.ready }
func (f *fakeDesktopUpdateCheck) Show()                                    {}
func (f *fakeDesktopUpdateCheck) RefreshMenus()                            {}
func (f *fakeDesktopUpdateCheck) CheckUpdate(context.Context) (any, error) { return f.result, f.err }
func (f *fakeDesktopUpdateCheck) InstallUpdate(context.Context, string, string) error {
	return nil
}

func TestV2B2_UpdateCheckSanitizesErrorAndIncludesNotes(t *testing.T) {
	a := fixtureApp(t)
	a.mu.Lock()
	a.config.Token = "admin-secret-token-xyz"
	a.mu.Unlock()
	d := &fakeDesktopUpdateCheck{
		ready: true,
		err:   errors.New("GET https://user:superpass@example.com/manifest?token=admin-secret-token-xyz: dial timeout"),
	}
	a.AttachDesktop(d)

	w := request(t, a, "POST", "/api/v1/update/check", `{}`, true)
	if w.Code != 502 {
		t.Fatalf("expected 502, got %d %s", w.Code, w.Body.String())
	}
	var out struct {
		Error struct {
			Code   string `json:"code"`
			Detail string `json:"detail"`
		} `json:"error"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode failed: %v %s", err, w.Body.String())
	}
	if out.Error.Code != "update_check_failed" {
		t.Fatalf("expected controlled error code update_check_failed, got %q (body=%s)", out.Error.Code, w.Body.String())
	}
	if strings.Contains(out.Error.Detail, "superpass") || strings.Contains(out.Error.Detail, "admin-secret-token-xyz") {
		t.Fatalf("detail leaked secret: %q", out.Error.Detail)
	}

	d.err = nil
	d.result = map[string]any{
		"available": true,
		"current":   Version,
		"notes":     "bug fixes",
		"manifest":  map[string]any{"version": "9.9.9", "notes": "bug fixes"},
	}
	w = request(t, a, "POST", "/api/v1/update/check", `{}`, true)
	if w.Code != 200 {
		t.Fatalf("expected 200, got %d %s", w.Code, w.Body.String())
	}
	var okResp map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &okResp); err != nil {
		t.Fatal(err)
	}
	if okResp["notes"] != "bug fixes" {
		t.Fatalf("expected top-level notes, got %+v", okResp)
	}
}

func TestV2B2_UpdateRestartEndpointExistsAndProtectsActiveRequests(t *testing.T) {
	a := fixtureApp(t)
	a.mu.Lock()
	a.state.Active = 2
	a.mu.Unlock()

	w := request(t, a, "POST", "/api/v1/update/restart", `{}`, true)
	if w.Code != 409 || !strings.Contains(w.Body.String(), "active_requests_running") {
		t.Fatalf("expected 409 active_requests_running, got %d %s", w.Code, w.Body.String())
	}

	w = request(t, a, "POST", "/api/v1/update/restart", `{"force":true}`, true)
	if w.Code != 409 || !strings.Contains(w.Body.String(), "update_not_ready") {
		t.Fatalf("expected 409 update_not_ready when no staged update exists, got %d %s", w.Code, w.Body.String())
	}
}

func TestV2B2_OCRInstallAcceptsSourceAndSSEIncludesOCR(t *testing.T) {
	a := fixtureApp(t)
	// Block ocrInstall from hitting the network by holding a conflicting running op?
	// No: test source parsing with an invalid source first, and test SSE payload.
	w := request(t, a, "POST", "/api/v1/ocr/install", `{"source":"invalid_src"}`, true)
	if w.Code != 400 || !strings.Contains(w.Body.String(), "invalid_source") {
		t.Fatalf("expected 400 invalid_source, got %d %s", w.Code, w.Body.String())
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req := httptest.NewRequest("GET", "http://127.0.0.1:19820/api/v1/events", nil).WithContext(ctx)
	req.Header.Set("Authorization", "Bearer "+a.token())
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		a.events(rec, req)
	}()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		body := rec.Body.String()
		if strings.Contains(body, "\n\n") {
			cancel()
			<-done
			if !strings.Contains(body, `"ocr":`) {
				t.Fatalf("SSE status payload missing ocr field: %s", body)
			}
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	cancel()
	<-done
	t.Fatalf("SSE did not emit status payload in time: %q", rec.Body.String())
}

func TestV2B2_ManagerShowWithoutWindowReturnsOpenedBrowser(t *testing.T) {
	orig := openBrowserURL
	var opened string
	openBrowserURL = func(target string) error {
		opened = target
		return nil
	}
	defer func() { openBrowserURL = orig }()

	a := fixtureApp(t)
	defer a.Close()
	w := doAdminJSON(t, a, "POST", "/api/v1/manager/show", map[string]any{"route": "channels"})
	if w.Code != 200 {
		t.Fatalf("expected 200, got %d %s", w.Code, w.Body.String())
	}
	var resp map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &resp)
	if resp["opened"] != "browser" {
		t.Fatalf("expected opened=browser without desktop window, got %d %s", w.Code, w.Body.String())
	}
	if !strings.Contains(opened, "/manage#exchange=") || !strings.Contains(opened, "&route=channels") {
		t.Fatalf("unexpected opened browser URL: %q", opened)
	}
	if strings.Contains(w.Body.String(), "exchange=") {
		t.Fatalf("response must not leak exchange ticket: %s", w.Body.String())
	}
}

func TestV2B2_ExtensionDirRespectsCustomDataDir(t *testing.T) {
	customDir := filepath.Join(t.TempDir(), "custom-data")
	got := resolveExtensionInstallDir(customDir)
	want := filepath.Join(customDir, "extension")
	if filepath.Clean(got) != filepath.Clean(want) {
		t.Fatalf("expected custom dataDir extension path %q, got %q", want, got)
	}
}

func TestV2B2_UnifiedTaskLockBlocksOCRAndInstallAndIgnoresPendingRestart(t *testing.T) {
	a := fixtureApp(t)
	a.mu.Lock()
	a.operations = []Operation{{
		ID:        "op-ocr",
		Kind:      "ocr_install",
		State:     "running",
		UpdatedAt: time.Now().UTC(),
	}}
	a.mu.Unlock()

	w := request(t, a, "POST", "/api/v1/assets/install", `{"kind":"engine","backend":"cpu"}`, true)
	if w.Code != 409 || !strings.Contains(w.Body.String(), "installation_in_progress") || !strings.Contains(w.Body.String(), `"conflict_kind":"ocr_install"`) {
		t.Fatalf("expected 409 installation_in_progress with conflict_kind=ocr_install, got %d %s", w.Code, w.Body.String())
	}

	w = request(t, a, "POST", "/api/v1/runtime/fallback-cpu", `{}`, true)
	if w.Code != 409 || !strings.Contains(w.Body.String(), "installation_in_progress") || !strings.Contains(w.Body.String(), `"conflict_kind":"ocr_install"`) {
		t.Fatalf("expected fallback-cpu 409 installation_in_progress with conflict_kind=ocr_install, got %d %s", w.Code, w.Body.String())
	}

	a.mu.Lock()
	a.operations = []Operation{{
		ID:        "op-upd-pending",
		Kind:      "update",
		State:     "pending_restart",
		Step:      "ready_to_restart",
		UpdatedAt: time.Now().UTC(),
	}}
	a.mu.Unlock()
	w = request(t, a, "POST", "/api/v1/ocr/install", `{"source":"settings"}`, true)
	if w.Code == 409 {
		t.Fatalf("pending_restart must not block new tasks, got %d %s", w.Code, w.Body.String())
	}
	var op Operation
	_ = json.Unmarshal(w.Body.Bytes(), &op)
	a.cancelOperation(op.ID)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		done := true
		for _, cur := range a.operationSnapshot() {
			if cur.ID == op.ID && cur.State == "running" {
				done = false
			}
		}
		if done {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	a.Close()
}

func TestV2B2_RuntimeActionNormalizesDefaultDeploymentID(t *testing.T) {
	a := fixtureApp(t)
	w := request(t, a, "POST", "/api/v1/runtime/stop", `{"id":"default"}`, true)
	if w.Code != 202 {
		t.Fatalf("expected 202, got %d %s", w.Code, w.Body.String())
	}
	var op Operation
	if err := json.Unmarshal(w.Body.Bytes(), &op); err != nil {
		t.Fatal(err)
	}
	// The stop runs in the background and writes under the data dir; let it
	// finish before TempDir cleanup, or Windows refuses to remove the dir.
	t.Cleanup(func() {
		a.cancelOperation(op.ID)
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			running := false
			for _, cur := range a.operationSnapshot() {
				if cur.ID == op.ID && cur.State == "running" {
					running = true
				}
			}
			if !running {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		a.Close()
	})
	if op.DeploymentID != a.config.Model {
		t.Fatalf("expected normalized deployment_id %q, got %q", a.config.Model, op.DeploymentID)
	}
	views := a.deploymentViews()
	foundDefault := false
	for _, v := range views {
		if v.Default && v.ID == op.DeploymentID {
			foundDefault = true
		}
	}
	if !foundDefault {
		t.Fatalf("operation deployment_id %q does not match default deployment view %+v", op.DeploymentID, views)
	}
}

func TestV2B2_AssetsExposesAutoBackendResolution(t *testing.T) {
	a := fixtureApp(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"tag_name":"v0.9.5","assets":[]}`))
	}))
	defer srv.Close()
	a.catalog.API = srv.URL
	// Seed a fresh model catalog so the handler never reaches the real model site.
	modelCache := filepath.Join(a.dataDir, "catalog", catalog.ModelID(catalog.ModelRepo, "catalog")+".json")
	if err := os.MkdirAll(filepath.Dir(modelCache), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(modelCache, []byte(`[]`), 0o600); err != nil {
		t.Fatal(err)
	}
	w := request(t, a, "GET", "/api/v1/assets?backend=auto", "", true)
	if w.Code != 200 {
		t.Fatalf("expected 200, got %d %s", w.Code, w.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if _, ok := body["backend_resolved"]; !ok {
		t.Fatalf("expected backend_resolved field in /api/v1/assets response, got %+v", body)
	}
}

func TestV2B2_FallbackCPUSetsDeploymentIDImmediately(t *testing.T) {
	a := fixtureApp(t)
	dep := Deployment{ID: "dep-cpu-test", Model: "fixture.gguf", Version: "rev", Backend: "cuda"}
	a.mu.Lock()
	a.config.Deployments = append(a.config.Deployments, dep)
	a.deployments[dep.ID] = a.newDeployment(dep)
	a.mu.Unlock()

	w := request(t, a, "POST", "/api/v1/runtime/fallback-cpu", `{"id":"dep-cpu-test"}`, true)
	if w.Code != 202 {
		t.Fatalf("expected 202, got %d %s", w.Code, w.Body.String())
	}
	var op Operation
	if err := json.Unmarshal(w.Body.Bytes(), &op); err != nil {
		t.Fatal(err)
	}
	if op.DeploymentID != "dep-cpu-test" {
		t.Fatalf("expected returned op.DeploymentID=dep-cpu-test, got %q", op.DeploymentID)
	}
	a.cancelOperation(op.ID)
	a.Close()
	_ = os.RemoveAll(a.dataDir)
}
