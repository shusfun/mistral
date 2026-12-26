package main

import (
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/app"
)

func isolateCmdTestEnv(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	tmp := filepath.Join(home, "tmp")
	if err := os.MkdirAll(tmp, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(home, "AppData", "Local"))
	t.Setenv("USERPROFILE", home)
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, ".local", "share"))
	t.Setenv("TMP", tmp)
	t.Setenv("TEMP", tmp)
	t.Setenv("TMPDIR", tmp)
	return filepath.Join(home, "data")
}

func TestReproStartupListenAfterReady(t *testing.T) {
	dir := isolateCmdTestEnv(t)

	var newPluginDone atomic.Bool
	var listenedBeforeReady atomic.Bool
	addrCh := make(chan string, 1)
	appCh := make(chan *app.App, 1)

	deps := defaultServerDeps()
	deps.newPlugin = func(addr, dataDir string) (*app.App, error) {
		// Simulate constructor still running (e.g., slow initialization).
		time.Sleep(40 * time.Millisecond)
		a, err := app.NewPlugin(addr, dataDir)
		if err != nil {
			return nil, err
		}
		appCh <- a
		newPluginDone.Store(true)
		return a, nil
	}
	deps.listen = func(network, address string) (net.Listener, error) {
		if !newPluginDone.Load() {
			listenedBeforeReady.Store(true)
		}
		l, err := net.Listen(network, address)
		if err == nil {
			addrCh <- l.Addr().String()
		}
		return l, err
	}

	cfg := cliConfig{
		addr:       "127.0.0.1:0",
		dataDir:    dir,
		noOpen:     true,
		pluginMode: true,
	}

	done := make(chan error, 1)
	go func() {
		done <- runServer(cfg, deps)
	}()

	var listenAddr string
	select {
	case listenAddr = <-addrCh:
	case err := <-done:
		t.Fatalf("runServer exited before listening: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for listener")
	}

	var constructed *app.App
	select {
	case constructed = <-appCh:
	case err := <-done:
		t.Fatalf("runServer exited before app ready: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for app construction")
	}
	t.Cleanup(func() {
		constructed.Close()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
		}
	})

	if listenedBeforeReady.Load() {
		t.Fatal("net.Listen was called before app.NewPlugin finished returning")
	}

	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get("http://" + listenAddr + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz immediately after listen failed: %v", err)
	}
	var health map[string]any
	decodeErr := json.NewDecoder(resp.Body).Decode(&health)
	_ = resp.Body.Close()

	constructed.Close()
	if err := <-done; err != nil {
		t.Fatalf("runServer returned error: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /healthz status = %d, want 200", resp.StatusCode)
	}
	if decodeErr != nil || health["ok"] != true {
		t.Fatalf("unexpected /healthz body: err=%v body=%v", decodeErr, health)
	}
}
