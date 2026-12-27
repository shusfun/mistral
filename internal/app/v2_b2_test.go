package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/auth"
	"github.com/shusfun/mistral/internal/safefs"
)

func TestV2B2_AutoBackendSelectsCUDAAndFallsBackToCPUWhenMissing(t *testing.T) {
	if runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" {
		t.Skip("macOS arm64 always resolves auto to metal")
	}
	if runtime.GOOS != "windows" && runtime.GOOS != "linux" {
		// 夹具只含 Windows 与 Linux 的运行时包；macOS 没有 CUDA 发行包，不适用本用例。
		t.Skipf("CUDA runtime packages are only published for windows and linux, not %s", runtime.GOOS)
	}
	origDetect := deviceDetector
	origSupplement := SupplementRepository
	defer func() {
		deviceDetector = origDetect
		SupplementRepository = origSupplement
	}()
	SupplementRepository = "example/supplement"

	t.Run("cuda_available_and_asset_present", func(t *testing.T) {
		deviceDetector = func(context.Context) Device {
			return Device{
				OS:   runtime.GOOS,
				Arch: runtime.GOARCH,
				CUDA: true,
				GPUs: []GPU{{Name: "NVIDIA GeForce RTX 3070"}},
			}
		}
		a := fixtureApp(t)
		defer a.Close()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if strings.Contains(r.URL.Path, "latest") {
				_, _ = w.Write([]byte(`{"tag_name":"v0.9.5","assets":[{"name":"mistralrs-cuda-x86_64-pc-windows-msvc.zip","size":100,"digest":"sha256:1111111111111111111111111111111111111111111111111111111111111111","browser_download_url":"https://github.com/example/repo/releases/download/v0.9.5/cuda.zip"},{"name":"mistralrs-cpu-x86_64-pc-windows-msvc.zip","size":50,"digest":"sha256:2222222222222222222222222222222222222222222222222222222222222222","browser_download_url":"https://github.com/example/repo/releases/download/v0.9.5/cpu.zip"},{"name":"mistralrs-cuda-x86_64-unknown-linux-gnu.tar.gz","size":100,"digest":"sha256:3333333333333333333333333333333333333333333333333333333333333333","browser_download_url":"https://github.com/example/repo/releases/download/v0.9.5/cuda.tar.gz"}]}`))
				return
			}
			_, _ = w.Write([]byte(`{"tag_name":"v0.9.5","assets":[]}`))
		}))
		defer srv.Close()
		a.catalog.API = srv.URL

		_, res, err := a.engineAssetWithResolution(context.Background(), "auto")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Resolved != "cuda" || res.Reason != "cuda_detected" || res.GPUName != "NVIDIA GeForce RTX 3070" {
			t.Fatalf("unexpected resolution: %+v", res)
		}
	})

	t.Run("cuda_available_but_asset_missing_falls_back_to_cpu", func(t *testing.T) {
		deviceDetector = func(context.Context) Device {
			return Device{
				OS:   runtime.GOOS,
				Arch: runtime.GOARCH,
				CUDA: true,
				GPUs: []GPU{{Name: "NVIDIA GeForce RTX 3070"}},
			}
		}
		a := fixtureApp(t)
		defer a.Close()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if strings.Contains(r.URL.Path, "latest") {
				_, _ = w.Write([]byte(`{"tag_name":"v0.9.5","assets":[{"name":"mistralrs-cpu-x86_64-pc-windows-msvc.zip","size":50,"digest":"sha256:2222222222222222222222222222222222222222222222222222222222222222","browser_download_url":"https://github.com/example/repo/releases/download/v0.9.5/cpu.zip"},{"name":"mistralrs-cpu-x86_64-unknown-linux-gnu.tar.gz","size":50,"digest":"sha256:4444444444444444444444444444444444444444444444444444444444444444","browser_download_url":"https://github.com/example/repo/releases/download/v0.9.5/cpu.tar.gz"}]}`))
				return
			}
			_, _ = w.Write([]byte(`{"tag_name":"v0.9.5","assets":[]}`))
		}))
		defer srv.Close()
		a.catalog.API = srv.URL

		asset, res, err := a.engineAssetWithResolution(context.Background(), "auto")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if asset.Backend != "cpu" || res.Resolved != "cpu" || res.Reason != "cuda_asset_missing_fallback_cpu" || res.GPUName != "NVIDIA GeForce RTX 3070" {
			t.Fatalf("expected fallback to cpu with reason, got asset=%+v res=%+v", asset, res)
		}
	})

	t.Run("no_cuda_detected_resolves_cpu", func(t *testing.T) {
		deviceDetector = func(context.Context) Device {
			return Device{OS: runtime.GOOS, Arch: runtime.GOARCH, CUDA: false}
		}
		a := fixtureApp(t)
		defer a.Close()
		res := a.resolveAutoBackend(context.Background())
		if res.Resolved != "cpu" || res.Reason != "no_cuda_detected" {
			t.Fatalf("unexpected resolution: %+v", res)
		}
	})
}

func TestV2B2_PendingRestartRestoredAndInvalidClearedOnStartup(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	staged := filepath.Join(dir, "updates", "staged.bin")
	if err := os.MkdirAll(filepath.Dir(staged), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(staged, []byte("staged"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := a.savePendingRestart(pendingRestartRecord{
		Version:     "99.0.0",
		Mode:        "desktop",
		OperationID: "op-pend-1",
		Staged:      staged,
	}); err != nil {
		t.Fatal(err)
	}
	a.Close()

	reopened, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, op := range reopened.operationSnapshot() {
		if op.ID == "op-pend-1" && op.Kind == "update" && op.State == "pending_restart" && op.Step == "ready_to_restart" {
			found = true
		}
	}
	if !found {
		reopened.Close()
		t.Fatalf("expected pending_restart operation restored, got %+v", reopened.operationSnapshot())
	}
	reopened.Close()

	// Removing staged file should clear pending_restart on next startup.
	_ = safefs.Remove(staged)
	reopened2, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened2.Close()
	for _, op := range reopened2.operationSnapshot() {
		if op.ID == "op-pend-1" && op.State == "pending_restart" {
			t.Fatalf("stale pending_restart was not cleared after missing staged file: %+v", op)
		}
	}
}

func TestV2B2_UpdateRestartWebModeInvokesHelperAndProtectsActiveRequests(t *testing.T) {
	origHelper := startUpdateHelper
	var calledHelper, calledReq string
	startUpdateHelper = func(_ *App, helper, request string) error {
		calledHelper = helper
		calledReq = request
		return nil
	}
	defer func() { startUpdateHelper = origHelper }()

	a := fixtureApp(t)
	defer a.Close()
	updatesDir := filepath.Join(a.dataDir, "updates")
	_ = os.MkdirAll(updatesDir, 0700)
	staged := filepath.Join(updatesDir, "app.next")
	helper := filepath.Join(updatesDir, "updater.exe")
	reqFile := filepath.Join(updatesDir, "apply.json")
	for _, f := range []string{staged, helper, reqFile} {
		if err := os.WriteFile(f, []byte("x"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := a.savePendingRestart(pendingRestartRecord{
		Version:     "99.0.0",
		Mode:        "web",
		OperationID: "op-web-1",
		Staged:      staged,
		Helper:      helper,
		Request:     reqFile,
	}); err != nil {
		t.Fatal(err)
	}
	a.mu.Lock()
	a.state.Active = 1
	a.mu.Unlock()

	w := request(t, a, "POST", "/api/v1/update/restart", `{}`, true)
	if w.Code != 409 || !strings.Contains(w.Body.String(), "active_requests_running") {
		t.Fatalf("expected 409 active_requests_running, got %d %s", w.Code, w.Body.String())
	}

	w = request(t, a, "POST", "/api/v1/update/restart", `{"force":true}`, true)
	if w.Code != 202 {
		t.Fatalf("expected 202, got %d %s", w.Code, w.Body.String())
	}
	if calledHelper != helper || calledReq != reqFile {
		t.Fatalf("expected helper=%q req=%q, got helper=%q req=%q", helper, reqFile, calledHelper, calledReq)
	}
	if _, ok := a.loadPendingRestart(); ok {
		t.Fatal("expected pending-restart.json cleared after restart trigger")
	}
}

func TestV2B2_StartDesktopUpdateForceAndActiveRequests(t *testing.T) {
	a := fixtureApp(t)
	defer a.Close()
	d := &fakeDesktopUpdateCheck{ready: true}
	a.AttachDesktop(d)

	a.mu.Lock()
	a.state.Active = 1
	a.mu.Unlock()

	if _, err := a.StartDesktopUpdate("", false); err == nil || err.Error() != "active_requests_running" {
		t.Fatalf("expected active_requests_running, got %v", err)
	}
	op, err := a.StartDesktopUpdate("", true)
	if err != nil {
		t.Fatalf("expected force=true to bypass active request check, got %v", err)
	}
	if op.Kind != "update" || op.Step != "checking" {
		t.Fatalf("unexpected op: %+v", op)
	}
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
}

func TestV2B2_ManagerShowExtensionClientDoesNotLeakTicketAndHandlesFailure(t *testing.T) {
	orig := openBrowserURL
	var opened string
	var openErr error
	openBrowserURL = func(target string) error {
		opened = target
		return openErr
	}
	defer func() { openBrowserURL = orig }()

	a := fixtureApp(t)
	defer a.Close()
	extID := "epficbaecbjclndbkkkdoliihpnbdejm"
	extToken := "ext-grant-secret-token"
	if _, err := a.authStore.ImportLegacy([]auth.LegacyGrant{{
		ID:         "g1",
		ClientType: auth.ClientTypeBrowserExtension,
		ClientID:   extID,
		Token:      extToken,
	}}); err != nil {
		t.Fatal(err)
	}

	w := doReq(a.Handler(), "POST", "http://127.0.0.1:19820/api/v1/manager/show", `{"route":"updates"}`, map[string]string{
		"Authorization": "Bearer " + extToken,
		"Origin":        "chrome-extension://" + extID,
		"Content-Type":  "application/json",
	})
	if w.Code != 200 {
		t.Fatalf("expected 200, got %d %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"opened":"browser"`) {
		t.Fatalf("expected opened=browser, got %s", w.Body.String())
	}
	if strings.Contains(w.Body.String(), "exchange") || strings.Contains(w.Body.String(), a.token()) {
		t.Fatalf("response leaked secret or ticket: %s", w.Body.String())
	}
	if !strings.Contains(opened, "#exchange=") || !strings.Contains(opened, "&route=updates") {
		t.Fatalf("unexpected local browser target: %q", opened)
	}

	// 3 秒内重复调用不再弹出新的浏览器窗口（防止已配对客户端反复弹窗）。
	opened = ""
	w = doAdminJSON(t, a, "POST", "/api/v1/manager/show", map[string]any{"route": "updates"})
	if w.Code != 200 || opened != "" {
		t.Fatalf("expected throttled repeat open to skip browser, got %d %s opened=%q", w.Code, w.Body.String(), opened)
	}

	a.mu.Lock()
	a.lastBrowserOpen = time.Time{}
	a.mu.Unlock()
	openErr = errors.New("browser unavailable")
	w = doAdminJSON(t, a, "POST", "/api/v1/manager/show", map[string]any{"route": "updates"})
	if w.Code != 503 || !strings.Contains(w.Body.String(), "manager_window_unavailable") {
		t.Fatalf("expected 503 manager_window_unavailable, got %d %s", w.Code, w.Body.String())
	}

	d := &fakeDesktopShowRoute{}
	a.AttachDesktop(d)
	w = doAdminJSON(t, a, "POST", "/api/v1/manager/show", map[string]any{"route": "overview"})
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"opened":"window"`) {
		t.Fatalf("expected 200 opened=window, got %d %s", w.Code, w.Body.String())
	}
}

func TestV2B2_OCRInstallSetsSourceOnOperation(t *testing.T) {
	a := fixtureApp(t)
	defer a.Close()
	w := request(t, a, "POST", "/api/v1/ocr/install", `{"source":"translate"}`, true)
	if w.Code != 202 {
		t.Fatalf("expected 202, got %d %s", w.Code, w.Body.String())
	}
	var op Operation
	if err := json.Unmarshal(w.Body.Bytes(), &op); err != nil {
		t.Fatal(err)
	}
	if op.Source != "translate" || op.Kind != "ocr_install" {
		t.Fatalf("unexpected ocr op: %+v", op)
	}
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
}

func TestV2B2_SanitizeErrorDetailAndUpdatePhase(t *testing.T) {
	raw := "GET https://u:p@example.com/x?api_key=abc123&ok=1 Authorization: Bearer secret-tok my-real-key"
	got := sanitizeErrorDetail(raw, "my-real-key")
	for _, forbidden := range []string{"u:p@", "abc123", "secret-tok", "my-real-key"} {
		if strings.Contains(got, forbidden) {
			t.Fatalf("sanitizeErrorDetail leaked %q in %q", forbidden, got)
		}
	}
	if len([]rune(sanitizeErrorDetail(strings.Repeat("中", 250)))) != 200 {
		t.Fatal("expected rune truncation to 200")
	}

	a := fixtureApp(t)
	defer a.Close()
	a.mu.Lock()
	a.operations = []Operation{{ID: "op-phase", Kind: "update", State: "running", UpdatedAt: time.Now().UTC()}}
	a.mu.Unlock()
	a.UpdatePhase("op-phase", "switching_source", "mirror.example.com")
	op := a.operationSnapshot()[0]
	if op.Step != "downloading" || op.Source != "mirror.example.com" {
		t.Fatalf("expected step=downloading source=mirror.example.com, got %+v", op)
	}
	a.UpdatePhase("op-phase", "installing", "")
	if step := a.operationSnapshot()[0].Step; step != "extracting" {
		t.Fatalf("expected installing -> extracting, got %q", step)
	}
	a.UpdatePhase("op-phase", "update_ready", "")
	if step := a.operationSnapshot()[0].Step; step != "ready_to_restart" {
		t.Fatalf("expected update_ready -> ready_to_restart, got %q", step)
	}
}
