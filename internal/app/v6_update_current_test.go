package app

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/update"
)

func waitOpDone(t *testing.T, a *App, id string) Operation {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		for _, op := range a.operationSnapshot() {
			if op.ID == id && op.State != "running" {
				return op
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("operation %s did not finish in time", id)
	return Operation{}
}

func TestV6_OperationHandlesErrAlreadyCurrent(t *testing.T) {
	a := fixtureApp(t)
	op := a.operation("update", "", func(context.Context, string) error {
		return ErrAlreadyCurrent
	})
	done := waitOpDone(t, a, op.ID)
	if done.State != "success" || done.Step != "already_current" || done.Error != "" || done.Detail != "" || done.AssetKind != "update" || done.AssetID != Version {
		t.Fatalf("unexpected operation result for ErrAlreadyCurrent: %+v", done)
	}
}

func TestV6_UpdateInstallAlreadyCurrentIsSuccess(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	manifestBytes, err := json.Marshal(update.Manifest{
		Version:      "v" + strings.TrimPrefix(Version, "v"),
		ReleaseEpoch: update.ReleaseEpoch,
		ExpiresAt:    time.Now().Add(time.Hour).Format(time.RFC3339),
	})
	if err != nil {
		t.Fatal(err)
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, manifestBytes))
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, ".sig") {
			_, _ = w.Write([]byte(sig))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(manifestBytes)
	}))
	defer srv.Close()

	origRepo, origKey := UpdateRepository, UpdatePublicKey
	origURL, origClient := updateManifestURL, updateHTTPClient
	UpdateRepository = "example/mistral"
	UpdatePublicKey = base64.StdEncoding.EncodeToString(pub)
	updateManifestURL = srv.URL + "/release-manifest.json"
	updateHTTPClient = srv.Client()
	defer func() {
		UpdateRepository = origRepo
		UpdatePublicKey = origKey
		updateManifestURL = origURL
		updateHTTPClient = origClient
	}()

	a := fixtureApp(t)
	w := request(t, a, "POST", "/api/v1/update/install", `{}`, true)
	if w.Code != 202 {
		t.Fatalf("expected 202, got %d %s", w.Code, w.Body.String())
	}
	var started Operation
	if err := json.Unmarshal(w.Body.Bytes(), &started); err != nil {
		t.Fatal(err)
	}
	done := waitOpDone(t, a, started.ID)
	if done.State != "success" || done.Step != "already_current" || done.Error != "" || done.Detail != "" {
		t.Fatalf("expected success/already_current, got %+v", done)
	}
}

func TestV6_StartupMigratesNoPendingReleaseFailure(t *testing.T) {
	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	a.mu.Lock()
	a.operations = []Operation{
		{
			ID:        "op-legacy-npr",
			Kind:      "update",
			State:     "failed",
			Step:      "checking",
			Error:     "operation_failed",
			Detail:    "updater: no pending release (call Check first)",
			UpdatedAt: time.Now().UTC(),
		},
		{
			ID:        "op-other-fail",
			Kind:      "update",
			State:     "failed",
			Step:      "downloading",
			Error:     "update_download_failed",
			Detail:    "network timeout",
			UpdatedAt: time.Now().UTC(),
		},
	}
	a.mu.Unlock()
	if err := a.save(); err != nil {
		t.Fatal(err)
	}
	a.Close()

	reopened, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()

	var migrated, other Operation
	for _, op := range reopened.operationSnapshot() {
		if op.ID == "op-legacy-npr" {
			migrated = op
		}
		if op.ID == "op-other-fail" {
			other = op
		}
	}
	if migrated.State != "success" || migrated.Step != "already_current" || migrated.Error != "" || migrated.Detail != "" || migrated.AssetKind != "update" || migrated.AssetID != Version {
		t.Fatalf("expected legacy no pending release op migrated, got %+v", migrated)
	}
	if other.State != "failed" || other.Error != "update_download_failed" {
		t.Fatalf("unrelated failed op should remain failed, got %+v", other)
	}
}
