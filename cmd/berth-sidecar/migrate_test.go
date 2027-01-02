package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/shusfun/mistral/internal/app"
	"github.com/shusfun/mistral/internal/auth"
)

func TestSidecarPrepareMigrateOfflineCheckpointsExistingWithoutCreatingEmpty(t *testing.T) {
	baseDir := t.TempDir()
	hotDir := filepath.Join(t.TempDir(), "hot")
	t.Setenv(app.EnvMistralHotDir, hotDir)

	// Seed auth.db only; leave translation.sqlite3 absent.
	authSt, err := auth.Open(hotDir, auth.Options{})
	if err != nil {
		t.Fatalf("auth.Open failed: %v", err)
	}
	if _, _, err := authSt.Issue(auth.IssueRequest{
		ClientType: "extension",
		ClientID:   "ext-offline-sidecar",
		Label:      "Offline Sidecar",
	}); err != nil {
		_ = authSt.Close()
		t.Fatalf("Issue failed: %v", err)
	}
	_ = authSt.Close()

	sc := newSidecar(func(string) string { return "" }, nil)
	sc.dataDir = baseDir

	res := runRPC(t, sc, `{"jsonrpc":"2.0","id":"pm1","method":"berth.prepare_migrate"}`+"\n")
	if len(res) != 1 || res[0].Error != nil {
		t.Fatalf("unexpected rpc responses: %+v", res)
	}
	raw, _ := json.Marshal(res[0].Result)
	var pm app.PrepareMigrateResult
	if err := json.Unmarshal(raw, &pm); err != nil {
		t.Fatal(err)
	}
	if !pm.OK || pm.Mode != "offline" {
		t.Fatalf("unexpected prepare_migrate result: %+v", pm)
	}
	if pm.Checkpointed.AuthDB.Status != "checkpointed" {
		t.Fatalf("expected auth_db checkpointed, got %+v", pm.Checkpointed.AuthDB)
	}
	if pm.Checkpointed.TranslationDB.Status != "skipped" {
		t.Fatalf("expected translation_db skipped, got %+v", pm.Checkpointed.TranslationDB)
	}
	if _, err := os.Stat(filepath.Join(hotDir, "translation.sqlite3")); !os.IsNotExist(err) {
		t.Fatal("offline prepare_migrate must not create translation.sqlite3")
	}
}

func TestSidecarPrepareMigrateForwardsWhenServiceOnline(t *testing.T) {
	called := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/berth/prepare-migrate" {
			called = true
			if r.Header.Get("Authorization") != "Bearer tok-pm" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"ok":true,"mode":"service","cancelled_tasks":["op1"],"cancelled_count":1,"pending_cancelled_count":0,"checkpointed":{"auth_db":{"status":"checkpointed","exists":true},"translation_db":{"status":"skipped","exists":false}}}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	sc := newSidecar(func(k string) string {
		if k == envServiceInferURL {
			return srv.URL
		}
		return ""
	}, srv.Client())
	sc.dataDir = t.TempDir()
	sc.tokenLoader = func(string) (string, error) { return "tok-pm", nil }

	res := runRPC(t, sc, `{"jsonrpc":"2.0","id":"pm2","method":"berth.prepare_migrate"}`+"\n")
	if !called {
		t.Fatal("expected sidecar to forward berth.prepare_migrate to running service")
	}
	if len(res) != 1 || res[0].Error != nil {
		t.Fatalf("unexpected responses: %+v", res)
	}
	raw, _ := json.Marshal(res[0].Result)
	var pm app.PrepareMigrateResult
	if err := json.Unmarshal(raw, &pm); err != nil {
		t.Fatal(err)
	}
	if !pm.OK || pm.Mode != "service" || pm.CancelledCount != 1 {
		t.Fatalf("unexpected forwarded result: %+v", pm)
	}
}

func TestSidecarPrepareMigrateDoesNotFallbackOnUpstreamError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":"busy"}`))
	}))
	defer srv.Close()

	sc := newSidecar(func(k string) string {
		if k == envServiceInferURL {
			return srv.URL
		}
		return ""
	}, srv.Client())
	sc.dataDir = t.TempDir()
	sc.tokenLoader = func(string) (string, error) { return "tok-pm", nil }

	res := runRPC(t, sc, `{"jsonrpc":"2.0","id":"pm3","method":"berth.prepare_migrate"}`+"\n")
	if len(res) != 1 || res[0].Error == nil {
		t.Fatalf("expected RPC error from upstream 503, got %+v", res)
	}
	if res[0].Error.Message != "busy" {
		t.Fatalf("expected error message 'busy', got %+v", res[0].Error)
	}
}
