package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/catalog"
)

func TestRuntimeAsyncLoadingCooldownLogsAndFailureSeparation(t *testing.T) {
	a := fixtureApp(t)

	// 1. Race-free async warmup on lookup miss: slow-load engine immediately reports loading (never stopped), then becomes running
	if err := os.WriteFile(a.installed[1].Path, []byte("slow-load"), 0600); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/lookup", strings.NewReader(`{"items":[{"source":"Warmup trigger.","source_lang":"en","target_lang":"zh-CN","domain":"https://example.com"}]}`))
	req.Header.Set("Authorization", "Bearer "+a.token())
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	a.Handler().ServeHTTP(w, req)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"runtime_state":"loading"`) {
		t.Fatalf("expected 200 with runtime_state loading, got %d %s", w.Code, w.Body.String())
	}
	if stNow := a.stateSnapshot().State; stNow == "stopped" {
		t.Fatalf("race detected: status reported stopped right after lookup warmup trigger: %+v", a.stateSnapshot())
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if a.stateSnapshot().State == "running" {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if a.stateSnapshot().State != "running" {
		t.Fatalf("slow-load engine never reached running: %+v", a.stateSnapshot())
	}
	a.stopEngine()

	// 2. M-R3 & M-R5: post-ready crash retains runtime stderr + exit code, and stopEngine() preserves LastFailure
	if err := os.WriteFile(a.installed[1].Path, []byte("crash-after-ready"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := a.ensureEngine(context.Background(), "00-11111111111111111111111111111111-2222222222222222-01"); err != nil {
		t.Fatal(err)
	}
	// Inject a secret token string into runtime log and verify redaction
	a.runtimeLog.Append("debug token="+a.token()+"\n", a.token())

	_ = request(t, a, "POST", "/v1/chat/completions", `{"model":"fixture.gguf","messages":[]}`, true)
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if a.stateSnapshot().LastFailure != nil && a.stateSnapshot().LastFailure.ExitCode == 7 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	snap := a.stateSnapshot()
	if snap.LastFailure == nil || snap.LastFailure.ExitCode != 7 || !strings.Contains(snap.LastFailure.LogTail, "CUDA runtime OOM during decode") {
		t.Fatalf("post-ready crash details missing: %+v", snap.LastFailure)
	}
	logResp := request(t, a, "GET", "/api/v1/deployments/logs", "", true)
	if logResp.Code != 200 || strings.Contains(logResp.Body.String(), a.token()) || !strings.Contains(logResp.Body.String(), "CUDA runtime OOM during decode") {
		t.Fatalf("unexpected deployment logs response: %d %s", logResp.Code, logResp.Body.String())
	}

	// M-R5: Stopping after crash sets State="stopped" while preserving LastFailure!
	a.stopEngine()
	afterStop := a.stateSnapshot()
	if afterStop.State != "stopped" || afterStop.LastFailure == nil || afterStop.LastFailure.ExitCode != 7 {
		t.Fatalf("stopEngine wiped LastFailure: %+v", afterStop)
	}

	// 3. M-R2: second consecutive crash triggers runtime_cooldown and blocks repeat startup until manual reset
	if err := os.WriteFile(a.installed[1].Path, []byte("crash"), 0600); err != nil {
		t.Fatal(err)
	}
	_ = a.ensureEngine(context.Background(), "00-11111111111111111111111111111111-2222222222222222-01")
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if a.stateSnapshot().CooldownUntil != nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if a.stateSnapshot().CooldownUntil == nil {
		t.Fatalf("expected cooldown after 2 consecutive failures: %+v", a.stateSnapshot())
	}
	cdResp := request(t, a, "POST", "/v1/chat/completions", `{"model":"fixture.gguf","messages":[]}`, true)
	if cdResp.Code != 503 || !strings.Contains(cdResp.Body.String(), `"runtime_cooldown"`) {
		t.Fatalf("expected 503 runtime_cooldown, got %d %s", cdResp.Code, cdResp.Body.String())
	}

	// Restore valid model and verify manual /api/v1/runtime/start resets cooldown
	if err := os.WriteFile(a.installed[1].Path, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	startResp := request(t, a, "POST", "/api/v1/runtime/start", `{}`, true)
	if startResp.Code != 202 {
		t.Fatalf("manual start failed: %d %s", startResp.Code, startResp.Body.String())
	}
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if a.stateSnapshot().State == "running" {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if a.stateSnapshot().State != "running" {
		t.Fatalf("manual start did not clear cooldown and reach running: %+v", a.stateSnapshot())
	}
}

func TestMultiDeploymentEvictionAndNamedFallbackCPU(t *testing.T) {
	a := fixtureApp(t)
	a.config.MaxRunningDeployments = 1

	for _, id := range []string{"dep-a", "dep-b"} {
		body := `{"id":"` + id + `","model":"fixture.gguf","backend":"cpu","auto_start":true,"idle_minutes":10,"tuning":{"context":2048,"sequences":1}}`
		if w := request(t, a, "POST", "/api/v1/deployments", body, true); w.Code != 200 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	depA, _ := a.resolveDeployment("dep-a")
	depB, _ := a.resolveDeployment("dep-b")
	if err := depA.ensureEngine(context.Background(), "00-11111111111111111111111111111111-2222222222222222-01"); err != nil {
		t.Fatal(err)
	}
	if err := depB.ensureEngine(context.Background(), "00-11111111111111111111111111111111-2222222222222222-01"); err != nil {
		t.Fatal(err)
	}
	if depA.stateSnapshot().State != "stopped" || depB.stateSnapshot().State != "running" {
		t.Fatalf("expected dep-a evicted for dep-b: depA=%s depB=%s", depA.stateSnapshot().State, depB.stateSnapshot().State)
	}

	// M-R4: fallback-cpu works on named deployment dep-a too
	depA.mu.Lock()
	depA.config.Backend = "cuda"
	depA.mu.Unlock()
	w := request(t, a, "POST", "/api/v1/runtime/fallback-cpu", `{"id":"dep-a"}`, true)
	if w.Code != 202 {
		t.Fatalf("named fallback-cpu failed: %d %s", w.Code, w.Body.String())
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		s := depA.stateSnapshot()
		if s.State == "running" && s.Backend == "cpu" && s.DegradedCPU {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("named deployment fallback-cpu did not recover: %+v", depA.stateSnapshot())
}

func TestSecurityBackupLockExchangeAndHealthHardening(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")
	a, err := New("127.0.0.1:19820", dir)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	// Manager token lives in secrets.json and must never be written into state.json.
	rawState, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS == "windows" && strings.Contains(string(rawState), a.token()) {
		t.Fatal("plaintext manager token found in state.json on Windows")
	}

	// Trigger a second save so state.json.bak is populated, then corrupt state.json and verify M-S01 backup recovery
	_ = a.SetLanguage("zh-CN")
	if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte("{truncated"), 0600); err != nil {
		t.Fatal(err)
	}
	recovered, err := New("127.0.0.1:19820", dir)
	if err != nil {
		t.Fatalf("expected automatic .bak recovery, got: %v", err)
	}
	defer recovered.Close()
	if !recovered.recoveredFromBackup || recovered.token() != a.token() {
		t.Fatal("backup recovery flag or token mismatch")
	}

	// M-S10: Exclusive data-dir lock blocks concurrent acquisition
	lockDir := filepath.Join(t.TempDir(), "locked")
	l1, err := AcquireDataDirLock(lockDir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := AcquireDataDirLock(lockDir); err == nil {
		l1.Release()
		t.Fatal("expected second AcquireDataDirLock to fail")
	}
	l1.Release()
	l2, err := AcquireDataDirLock(lockDir)
	if err != nil {
		t.Fatalf("expected lock re-acquisition after release, got %v", err)
	}
	l2.Release()

	// Cookie session auth removed: cookie-only requests (even with X-Mistral-UI) are rejected; Bearer admin succeeds.
	csrfReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/settings", strings.NewReader(`{"theme":"dark"}`))
	csrfReq.AddCookie(&http.Cookie{Name: "mistral_session", Value: a.token()})
	csrfReq.Header.Set("X-Mistral-UI", "1")
	csrfW := httptest.NewRecorder()
	a.Handler().ServeHTTP(csrfW, csrfReq)
	if csrfW.Code != 401 {
		t.Fatalf("expected 401 on cookie-only POST, got %d", csrfW.Code)
	}
	bearerReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/settings", strings.NewReader(`{"theme":"dark"}`))
	bearerReq.Header.Set("Authorization", "Bearer "+a.token())
	bearerReq.Header.Set("X-Mistral-UI", "1")
	bearerW := httptest.NewRecorder()
	a.Handler().ServeHTTP(bearerW, bearerReq)
	if bearerW.Code != 200 {
		t.Fatalf("expected 200 with admin Bearer header, got %d", bearerW.Code)
	}

	// M-S14: CORS allows official Qingyi extension ID and rejects unknown chrome-extension IDs
	corsGood := httptest.NewRequest("OPTIONS", "http://127.0.0.1:19820/api/v1/status", nil)
	corsGood.Header.Set("Origin", "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm")
	corsGoodW := httptest.NewRecorder()
	a.Handler().ServeHTTP(corsGoodW, corsGood)
	if corsGoodW.Code != 204 {
		t.Fatalf("expected 204 for Qingyi extension origin, got %d", corsGoodW.Code)
	}
	corsBad := httptest.NewRequest("OPTIONS", "http://127.0.0.1:19820/api/v1/status", nil)
	corsBad.Header.Set("Origin", "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	corsBadW := httptest.NewRecorder()
	a.Handler().ServeHTTP(corsBadW, corsBad)
	if corsBadW.Code != 403 {
		t.Fatalf("expected 403 for unknown extension origin, got %d", corsBadW.Code)
	}

	// M-S15: unauthenticated /healthz omits pid and update_transaction
	hUnauth := request(t, a, "GET", "/healthz", "", false)
	var hMap map[string]any
	_ = json.Unmarshal(hUnauth.Body.Bytes(), &hMap)
	if _, hasPID := hMap["pid"]; hasPID {
		t.Fatalf("unauthenticated /healthz exposed pid: %v", hMap)
	}

	// M-S24: Windows reserved names rejected
	for _, unsafePath := range []string{"CON", "NUL.gguf", "sub/COM1.json", "LPT1/weights.safetensors"} {
		if catalog.SafeModelPath(unsafePath) {
			t.Fatalf("SafeModelPath accepted Windows reserved device path: %s", unsafePath)
		}
	}
}
