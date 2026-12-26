package app

import (
	"bytes"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/auth"
)

type fileStatSnapshot struct {
	size    int64
	modTime time.Time
}

func snapshotDirFiles(t *testing.T, root string) map[string]fileStatSnapshot {
	t.Helper()
	out := map[string]fileStatSnapshot{}
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		out[filepath.ToSlash(rel)] = fileStatSnapshot{
			size:    info.Size(),
			modTime: info.ModTime(),
		}
		return nil
	})
	if err != nil {
		t.Fatalf("snapshotDirFiles(%s): %v", root, err)
	}
	return out
}

func enableTestFileLogging(t *testing.T, a *App) {
	t.Helper()
	prevLogger := slog.Default()
	logCloser := a.EnableLogging()
	t.Cleanup(func() {
		slog.SetDefault(prevLogger)
		_ = logCloser.Close()
	})
}

func TestReproPluginModeHealthzZeroDiskWrites(t *testing.T) {
	dir := t.TempDir()
	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin failed: %v", err)
	}
	defer a.Close()

	// Seed a paired extension token so heartbeat requests succeed without mutating state.json.
	extToken := randomToken()
	if _, err := a.authStore.ImportLegacy([]auth.LegacyGrant{{
		ID:         "grant-idle-test",
		ClientType: auth.ClientTypeBrowserExtension,
		ClientID:   "epficbaecbjclndbkkkdoliihpnbdejm",
		Token:      extToken,
		CreatedAt:  time.Now().UTC(),
	}}); err != nil {
		t.Fatalf("ImportLegacy failed: %v", err)
	}

	enableTestFileLogging(t, a)

	srv := httptest.NewServer(a.Handler())
	defer srv.Close()
	client := srv.Client()

	sendHeartbeat := func(label string) {
		t.Helper()
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/extension/heartbeat", bytes.NewReader([]byte(`{"version":"0.2.0"}`)))
		req.Header.Set("Authorization", "Bearer "+extToken)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("POST /api/v1/extension/heartbeat %s failed: %v", label, err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST /api/v1/extension/heartbeat %s status = %d, want 200", label, resp.StatusCode)
		}
	}

	// Warm up once so ADR 0026's first-use last_used write settles before taking the baseline snapshot.
	sendHeartbeat("warmup")

	// Ensure any previous writes settle before taking baseline snapshot.
	before := snapshotDirFiles(t, dir)

	for i := range 100 {
		resp, err := client.Get(srv.URL + "/healthz")
		if err != nil {
			t.Fatalf("GET /healthz #%d failed: %v", i, err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /healthz #%d status = %d, want 200", i, resp.StatusCode)
		}
	}

	for i := range 10 {
		sendHeartbeat("#" + string(rune('0'+i)))
	}

	after := snapshotDirFiles(t, dir)
	for name, aStat := range after {
		bStat, existed := before[name]
		if !existed {
			t.Errorf("idle probe created new file %q (size=%d)", name, aStat.size)
			continue
		}
		if aStat.size != bStat.size || !aStat.modTime.Equal(bStat.modTime) {
			t.Errorf("idle probe modified file %q: size %d -> %d, mtime %v -> %v", name, bStat.size, aStat.size, bStat.modTime, aStat.modTime)
		}
	}
	for name := range before {
		if _, exists := after[name]; !exists {
			t.Errorf("idle probe removed file %q", name)
		}
	}
}

func TestPluginModeHealthzMemoryBounded(t *testing.T) {
	dir := t.TempDir()
	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin failed: %v", err)
	}
	defer a.Close()

	enableTestFileLogging(t, a)

	srv := httptest.NewServer(a.Handler())
	defer srv.Close()
	client := srv.Client()

	hit := func(n int) {
		for i := range n {
			resp, err := client.Get(srv.URL + "/healthz")
			if err != nil {
				t.Fatalf("GET /healthz #%d failed: %v", i, err)
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("GET /healthz #%d status = %d, want 200", i, resp.StatusCode)
			}
		}
	}

	// Warm up connection pool and caches before sampling baseline.
	hit(20)
	runtime.GC()
	var before runtime.MemStats
	runtime.ReadMemStats(&before)
	goroutinesBefore := runtime.NumGoroutine()

	hit(1000)
	runtime.GC()
	var after runtime.MemStats
	runtime.ReadMemStats(&after)
	goroutinesAfter := runtime.NumGoroutine()

	var heapGrowth int64
	if after.HeapAlloc > before.HeapAlloc {
		heapGrowth = int64(after.HeapAlloc - before.HeapAlloc)
	}
	t.Logf("healthz x1000 memory: before=%dB after=%dB growth=%dB goroutines=%d->%d",
		before.HeapAlloc, after.HeapAlloc, heapGrowth, goroutinesBefore, goroutinesAfter)

	// After GC with model unloaded, 1000 /healthz probes must not leak heap or goroutines.
	const maxAllowedHeapGrowth = 2 << 20 // 2 MiB
	if heapGrowth > maxAllowedHeapGrowth {
		t.Fatalf("heap grew by %d bytes after 1000 /healthz probes (limit %d bytes)", heapGrowth, maxAllowedHeapGrowth)
	}
	if goroutinesAfter > goroutinesBefore+2 {
		t.Fatalf("goroutines grew from %d to %d after 1000 /healthz probes", goroutinesBefore, goroutinesAfter)
	}
}

func TestPluginModeUnexpectedEngineExitDoesNotSelfRestart(t *testing.T) {
	a := fixtureApp(t)
	a.SetPluginMode(true)
	if err := os.WriteFile(a.installed[1].Path, []byte("crash"), 0600); err != nil {
		t.Fatal(err)
	}
	// Trigger a single explicit start that exits unexpectedly.
	_ = a.ensureEngine(t.Context(), "00-11111111111111111111111111111111-2222222222222222-01")

	startsFile := filepath.Join(a.dataDir, "hf-cache", "starts")
	raw1, err := os.ReadFile(startsFile)
	if err != nil {
		t.Fatalf("expected starts file after crash: %v", err)
	}
	count1 := len(bytes.Split(bytes.TrimSpace(raw1), []byte("\n")))
	if count1 != 1 {
		t.Fatalf("expected exactly 1 engine start, got %d", count1)
	}

	// Wait briefly and confirm plugin mode does NOT auto-resurrect the crashed engine.
	time.Sleep(250 * time.Millisecond)
	raw2, err := os.ReadFile(startsFile)
	if err != nil {
		t.Fatalf("read starts file: %v", err)
	}
	count2 := len(bytes.Split(bytes.TrimSpace(raw2), []byte("\n")))
	if count2 != 1 {
		t.Fatalf("engine self-restarted in plugin mode: starts %d -> %d", count1, count2)
	}
	a.mu.Lock()
	eng := a.engine
	a.mu.Unlock()
	if eng != nil {
		t.Fatal("expected a.engine == nil after crash without self-restart")
	}
}

func TestPluginModeIdle60sZeroDiskWrites(t *testing.T) {
	prevInterval := idleLoopInterval
	idleLoopInterval = 5 * time.Millisecond
	t.Cleanup(func() { idleLoopInterval = prevInterval })

	dir := t.TempDir()
	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin failed: %v", err)
	}
	enableTestFileLogging(t, a)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		a.Close()
		t.Fatalf("listen: %v", err)
	}
	done := make(chan error, 1)
	go func() {
		done <- a.ServeListener(ln)
	}()

	// Wait until server is listening & initial DB migration finishes before taking the idle snapshot.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		resp, gErr := http.Get("http://" + ln.Addr().String() + "/healthz")
		if gErr == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == 200 {
				break
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)
	if _, statErr := os.Stat(filepath.Join(dir, "instance.json")); !os.IsNotExist(statErr) {
		a.Close()
		<-done
		t.Fatalf("plugin mode must skip writeInstanceRecord, got stat err=%v", statErr)
	}
	before := snapshotDirFiles(t, dir)
	time.Sleep(120 * time.Millisecond)
	after := snapshotDirFiles(t, dir)

	// Closing unchanged plugin app must also skip rewriting state.json (digest check).
	a.Close()
	<-done
	afterClose := snapshotDirFiles(t, dir)

	for label, snap := range map[string]map[string]fileStatSnapshot{"idle": after, "afterClose": afterClose} {
		for name, aStat := range snap {
			bStat, existed := before[name]
			if !existed {
				t.Errorf("%s created file %q (size=%d)", label, name, aStat.size)
				continue
			}
			if aStat.size != bStat.size || !aStat.modTime.Equal(bStat.modTime) {
				t.Errorf("%s modified file %q: size %d -> %d, mtime %v -> %v", label, name, bStat.size, aStat.size, bStat.modTime, aStat.modTime)
			}
		}
	}
}

func TestPluginModeDownloadBusyPreventsIdleSleep(t *testing.T) {
	a, err := NewPlugin("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatalf("NewPlugin failed: %v", err)
	}
	defer a.Close()

	mockEng := &engineProcess{}
	a.mu.Lock()
	a.config.IdleMinutes = 1
	a.engine = mockEng
	a.state.State = "running"
	a.state.Active = 0
	a.lastUse = time.Now().Add(-30 * time.Minute)
	a.operations = append(a.operations, Operation{
		ID:        "dl-busy-1",
		Kind:      "install",
		State:     "running",
		UpdatedAt: time.Now().UTC(),
	})
	a.mu.Unlock()

	// stop(true) must leave mockEng intact because an install operation is running.
	a.stop(true)
	a.mu.Lock()
	stillRunning := a.engine == mockEng
	a.engine = nil
	a.mu.Unlock()
	if !stillRunning {
		t.Fatal("stop(true) stopped engine while download operation was running")
	}

	rr := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:19820/healthz", nil)
	req.Host = "127.0.0.1:19820"
	a.Handler().ServeHTTP(rr, req)
	if !bytes.Contains(rr.Body.Bytes(), []byte(`"busy":true`)) {
		t.Fatalf("expected busy:true during download, got %s", rr.Body.String())
	}
}
