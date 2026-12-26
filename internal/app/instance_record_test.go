package app

import (
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func waitForHealthz(t *testing.T, addr string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		resp, err := http.Get("http://" + addr + "/healthz")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for /healthz on %s", addr)
}

func TestInstanceRecordRemovedOnAppClose(t *testing.T) {
	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		a.Close()
		t.Fatalf("listen: %v", err)
	}
	done := make(chan error, 1)
	go func() {
		done <- a.ServeListener(ln)
	}()

	waitForHealthz(t, ln.Addr().String())
	if _, err := readInstanceRecord(dir); err != nil {
		a.Close()
		<-done
		t.Fatalf("expected instance.json present before Close, got err=%v", err)
	}

	a.Close()
	<-done

	if _, err := os.Stat(filepath.Join(dir, "instance.json")); !os.IsNotExist(err) {
		t.Fatalf("expected instance.json removed after Close, got err=%v", err)
	}
}

func TestInstanceRecordPluginModeNoFile(t *testing.T) {
	dir := t.TempDir()
	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin failed: %v", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		a.Close()
		t.Fatalf("listen: %v", err)
	}
	done := make(chan error, 1)
	go func() {
		done <- a.ServeListener(ln)
	}()

	waitForHealthz(t, ln.Addr().String())
	path := filepath.Join(dir, "instance.json")
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		a.Close()
		<-done
		t.Fatalf("plugin mode must not create instance.json before Close, got err=%v", err)
	}

	a.Close()
	<-done

	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("plugin mode must not create instance.json after Close, got err=%v", err)
	}
}

func TestInstanceRecordSchemaV2AndNoTmp(t *testing.T) {
	dir := t.TempDir()
	if err := writeInstanceRecord(dir, "127.0.0.1:19820", "inst-v2"); err != nil {
		t.Fatalf("writeInstanceRecord failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "instance.json.tmp")); !os.IsNotExist(err) {
		t.Fatalf("expected no instance.json.tmp leftover, got err=%v", err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "instance.json"))
	if err != nil {
		t.Fatalf("ReadFile failed: %v", err)
	}
	var fields map[string]any
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatalf("Unmarshal raw JSON failed: %v", err)
	}
	wantKeys := []string{"schema", "addr", "instance", "pid", "version", "api_version", "started_at", "updated_at"}
	if len(fields) != len(wantKeys) {
		t.Fatalf("field count = %d (%v), want %d", len(fields), fields, len(wantKeys))
	}
	for _, k := range wantKeys {
		if _, ok := fields[k]; !ok {
			t.Fatalf("missing JSON field %q in %s", k, string(raw))
		}
	}
	rec, err := readInstanceRecord(dir)
	if err != nil {
		t.Fatalf("readInstanceRecord failed: %v", err)
	}
	if rec.Schema != 2 {
		t.Fatalf("schema = %d, want 2", rec.Schema)
	}
	if !strings.HasPrefix(rec.Version, "v") {
		t.Fatalf("version = %q, want prefix 'v'", rec.Version)
	}
	if rec.APIVersion != clientAPIVersion {
		t.Fatalf("api_version = %d, want %d", rec.APIVersion, clientAPIVersion)
	}
	if rec.PID != os.Getpid() {
		t.Fatalf("pid = %d, want %d", rec.PID, os.Getpid())
	}
	if rec.Addr != "127.0.0.1:19820" || rec.Instance != "inst-v2" {
		t.Fatalf("unexpected addr/instance: %+v", rec)
	}
}

func TestInstanceRecordRewritePreservesStartedAtAndAdvancesUpdatedAt(t *testing.T) {
	dir := t.TempDir()
	if err := writeInstanceRecord(dir, "127.0.0.1:19820", "inst-1"); err != nil {
		t.Fatalf("first write failed: %v", err)
	}
	first, err := readInstanceRecord(dir)
	if err != nil {
		t.Fatalf("first read failed: %v", err)
	}

	time.Sleep(10 * time.Millisecond)

	if err := writeInstanceRecord(dir, "127.0.0.1:19821", "inst-1"); err != nil {
		t.Fatalf("second write failed: %v", err)
	}
	second, err := readInstanceRecord(dir)
	if err != nil {
		t.Fatalf("second read failed: %v", err)
	}
	if !second.StartedAt.Equal(first.StartedAt) {
		t.Fatalf("started_at changed: first=%v second=%v", first.StartedAt, second.StartedAt)
	}
	if !second.UpdatedAt.After(first.UpdatedAt) {
		t.Fatalf("updated_at did not advance: first=%v second=%v", first.UpdatedAt, second.UpdatedAt)
	}
}

func TestInstanceRecordOverwritesStalePID(t *testing.T) {
	dir := t.TempDir()
	stale := `{"schema":2,"addr":"127.0.0.1:1","instance":"stale","pid":999999,"version":"v0.0.1","api_version":1,"started_at":"2020-01-01T00:00:00Z","updated_at":"2020-01-01T00:00:00Z"}`
	if err := os.WriteFile(filepath.Join(dir, "instance.json"), []byte(stale), 0600); err != nil {
		t.Fatalf("seed stale file: %v", err)
	}
	if err := writeInstanceRecord(dir, "127.0.0.1:19822", "fresh"); err != nil {
		t.Fatalf("writeInstanceRecord failed: %v", err)
	}
	rec, err := readInstanceRecord(dir)
	if err != nil {
		t.Fatalf("readInstanceRecord failed: %v", err)
	}
	if rec.PID != os.Getpid() || rec.Instance != "fresh" || rec.Addr != "127.0.0.1:19822" || rec.Schema != 2 {
		t.Fatalf("stale record not overwritten as expected: %+v", rec)
	}
}

func TestRemoveInstanceRecordIfOwned(t *testing.T) {
	t.Run("owned_removed", func(t *testing.T) {
		dir := t.TempDir()
		if err := writeInstanceRecord(dir, "127.0.0.1:19820", "inst-own"); err != nil {
			t.Fatalf("write failed: %v", err)
		}
		if err := removeInstanceRecordIfOwned(dir, os.Getpid()); err != nil {
			t.Fatalf("removeInstanceRecordIfOwned failed: %v", err)
		}
		if _, err := os.Stat(filepath.Join(dir, "instance.json")); !os.IsNotExist(err) {
			t.Fatalf("expected owned file deleted, got err=%v", err)
		}
	})

	t.Run("other_pid_preserved", func(t *testing.T) {
		dir := t.TempDir()
		if err := writeInstanceRecord(dir, "127.0.0.1:19820", "inst-other"); err != nil {
			t.Fatalf("write failed: %v", err)
		}
		if err := removeInstanceRecordIfOwned(dir, os.Getpid()+1); err != nil {
			t.Fatalf("removeInstanceRecordIfOwned failed: %v", err)
		}
		if _, err := os.Stat(filepath.Join(dir, "instance.json")); err != nil {
			t.Fatalf("expected other pid file preserved, got err=%v", err)
		}
	})

	t.Run("missing_returns_nil", func(t *testing.T) {
		dir := t.TempDir()
		if err := removeInstanceRecordIfOwned(dir, os.Getpid()); err != nil {
			t.Fatalf("expected nil for missing file, got %v", err)
		}
	})

	t.Run("corrupted_preserved_returns_nil", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "instance.json")
		if err := os.WriteFile(path, []byte("{corrupted"), 0600); err != nil {
			t.Fatalf("write corrupted failed: %v", err)
		}
		if err := removeInstanceRecordIfOwned(dir, os.Getpid()); err != nil {
			t.Fatalf("expected nil for corrupted file, got %v", err)
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("expected corrupted file preserved, got err=%v", err)
		}
	})
}
