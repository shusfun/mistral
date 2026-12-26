package app

import (
	"bufio"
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

type dbFileSnapshot struct {
	exists  bool
	size    int64
	modTime time.Time
}

func statDBFiles(dir, base string) map[string]dbFileSnapshot {
	out := make(map[string]dbFileSnapshot, 3)
	for _, suffix := range []string{"", "-wal", "-shm"} {
		name := base + suffix
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			out[name] = dbFileSnapshot{exists: false}
			continue
		}
		out[name] = dbFileSnapshot{exists: true, size: info.Size(), modTime: info.ModTime()}
	}
	return out
}

func assertDBFilesUnchanged(t *testing.T, stage string, before, after map[string]dbFileSnapshot) {
	t.Helper()
	for name, b := range before {
		a := after[name]
		if b.exists != a.exists {
			t.Errorf("%s: %s exists changed %v -> %v", stage, name, b.exists, a.exists)
			continue
		}
		if b.exists && (b.size != a.size || !b.modTime.Equal(a.modTime)) {
			t.Errorf("%s: %s changed size %d -> %d, mtime %v -> %v", stage, name, b.size, a.size, b.modTime, a.modTime)
		}
	}
}

func TestPluginModeIdleZeroWrite(t *testing.T) {
	dir := t.TempDir()
	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin failed: %v", err)
	}
	defer a.Close()

	srv := httptest.NewServer(a.Handler())
	defer srv.Close()
	client := srv.Client()

	// Record baseline right after startup (before polling /api/v1/status and /api/v1/events).
	transBefore := statDBFiles(dir, "translation.sqlite3")
	authBefore := statDBFiles(dir, "auth.db")

	for name, snap := range transBefore {
		if snap.exists {
			t.Fatalf("fresh plugin start unexpectedly created %s", name)
		}
	}

	// Simulate 10+ minutes of status polling across >=11 TTL expirations by advancing cache state.
	for i := range 12 {
		if i > 0 {
			a.invalidateTempStorageCache()
			a.invalidateStoreStatusCache()
			a.invalidateUpdateStatusCache()
		}
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/status", nil)
		req.Header.Set("Authorization", "Bearer "+a.token())
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("GET /api/v1/status #%d failed: %v", i, err)
		}
		var statusBody struct {
			TranslationStore map[string]any `json:"translation_store"`
		}
		decErr := json.NewDecoder(resp.Body).Decode(&statusBody)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/v1/status #%d status = %d, want 200", i, resp.StatusCode)
		}
		if decErr != nil {
			t.Fatalf("decode /api/v1/status #%d failed: %v", i, decErr)
		}
		if got := statusBody.TranslationStore["state"]; got != "not_opened" {
			t.Fatalf("GET /api/v1/status #%d translation_store.state = %v, want not_opened (full=%v)", i, got, statusBody.TranslationStore)
		}

		// Connect to /api/v1/events, read initial status frame, then disconnect.
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		evReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/v1/events", nil)
		evReq.Header.Set("Authorization", "Bearer "+a.token())
		evResp, err := client.Do(evReq)
		if err != nil {
			cancel()
			t.Fatalf("GET /api/v1/events #%d failed: %v", i, err)
		}
		if evResp.StatusCode != http.StatusOK {
			_ = evResp.Body.Close()
			cancel()
			t.Fatalf("GET /api/v1/events #%d status = %d, want 200", i, evResp.StatusCode)
		}
		sc := bufio.NewScanner(evResp.Body)
		sawData := false
		for sc.Scan() {
			if strings.HasPrefix(sc.Text(), "data: ") {
				sawData = true
				break
			}
		}
		_ = evResp.Body.Close()
		cancel()
		if !sawData {
			t.Fatalf("GET /api/v1/events #%d closed before receiving any data frame", i)
		}
	}

	transAfter := statDBFiles(dir, "translation.sqlite3")
	authAfter := statDBFiles(dir, "auth.db")

	assertDBFilesUnchanged(t, "after_12_ttl_cycles_translation", transBefore, transAfter)
	assertDBFilesUnchanged(t, "after_12_ttl_cycles_auth", authBefore, authAfter)
}
