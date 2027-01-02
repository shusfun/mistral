package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/auth"
	"github.com/shusfun/mistral/internal/store"
)

func TestPrepareMigrateSkipsMissingDatabases(t *testing.T) {
	hotDir := filepath.Join(t.TempDir(), "hot")
	t.Setenv(EnvMistralHotDir, hotDir)

	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	defer a.Close()

	res, err := a.PrepareMigrate(context.Background())
	if err != nil {
		t.Fatalf("PrepareMigrate failed: %v", err)
	}
	if !res.OK || res.Mode != "service" {
		t.Fatalf("unexpected result: %+v", res)
	}
	if res.Checkpointed.AuthDB.Status != "skipped" || res.Checkpointed.AuthDB.Exists {
		t.Fatalf("expected auth.db skipped & absent, got %+v", res.Checkpointed.AuthDB)
	}
	if res.Checkpointed.TranslationDB.Status != "skipped" || res.Checkpointed.TranslationDB.Exists {
		t.Fatalf("expected translation.sqlite3 skipped & absent, got %+v", res.Checkpointed.TranslationDB)
	}
	for _, name := range []string{"auth.db", "translation.sqlite3"} {
		if _, statErr := os.Stat(filepath.Join(hotDir, name)); !os.IsNotExist(statErr) {
			t.Fatalf("PrepareMigrate must not create empty %s", name)
		}
	}
}

func TestPrepareMigrateCancelsActiveTaskAndCheckpointsWAL(t *testing.T) {
	hotDir := filepath.Join(t.TempDir(), "hot")
	t.Setenv(EnvMistralHotDir, hotDir)

	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	defer a.Close()

	// Create real WAL data in both auth.db and translation.sqlite3.
	if _, _, err := a.authStore.Issue(auth.IssueRequest{
		ClientType: "extension",
		ClientID:   "ext-migrate-test",
		Label:      "Migrate Test",
	}); err != nil {
		t.Fatalf("Issue failed: %v", err)
	}
	st := a.ensureTranslationStore()
	if st == nil {
		t.Fatal("ensureTranslationStore returned nil")
	}
	if err := st.EnqueueModelCache([]store.ModelCacheEntry{{
		Source:      "Hello",
		Translation: "你好",
		SourceLang:  "en",
		TargetLang:  "zh-CN",
		Channel:     "cloud",
		Scope:       "cloud:test",
	}}); err != nil {
		t.Fatalf("EnqueueModelCache failed: %v", err)
	}
	if err := st.Flush(); err != nil {
		t.Fatalf("store Flush failed: %v", err)
	}

	// Launch a cancellable install operation.
	started := make(chan struct{})
	op := a.operation("install", "trace-migrate", func(ctx context.Context, _ string) error {
		close(started)
		<-ctx.Done()
		return ErrUserCancelled
	})
	<-started

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	res, err := a.PrepareMigrate(ctx)
	if err != nil {
		t.Fatalf("PrepareMigrate failed: %v", err)
	}
	if !res.OK {
		t.Fatalf("expected ok=true, got %+v", res)
	}
	if res.CancelledCount != 1 || !slices.Contains(res.CancelledTasks, op.ID) {
		t.Fatalf("expected op %s cancelled, got %+v", op.ID, res)
	}
	if res.PendingCancelledCount != 0 {
		t.Fatalf("expected 0 pending cancelled tasks, got %d", res.PendingCancelledCount)
	}
	if res.Checkpointed.AuthDB.Status != "checkpointed" || !res.Checkpointed.AuthDB.Exists {
		t.Fatalf("expected auth.db checkpointed, got %+v", res.Checkpointed.AuthDB)
	}
	if res.Checkpointed.TranslationDB.Status != "checkpointed" || !res.Checkpointed.TranslationDB.Exists {
		t.Fatalf("expected translation.sqlite3 checkpointed, got %+v", res.Checkpointed.TranslationDB)
	}

	// Verify WAL files are truncated to 0 bytes (or removed) after checkpoint.
	for _, dbName := range []string{"auth.db", "translation.sqlite3"} {
		walPath := filepath.Join(hotDir, dbName+"-wal")
		if info, statErr := os.Stat(walPath); statErr == nil && info.Size() != 0 {
			t.Errorf("expected %s to be truncated to 0 bytes, got %d", walPath, info.Size())
		}
	}

	// Verify HTTP route requires admin auth and returns structured JSON.
	mux := a.Handler()
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:19820/api/v1/berth/prepare-migrate", nil)
	req.Header.Set("Authorization", "Bearer "+a.token())
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("HTTP prepare-migrate status = %d, body = %s", w.Code, w.Body.String())
	}
	var httpRes PrepareMigrateResult
	if err := json.Unmarshal(w.Body.Bytes(), &httpRes); err != nil {
		t.Fatalf("unmarshal HTTP response: %v", err)
	}
	if !httpRes.OK || httpRes.Mode != "service" {
		t.Fatalf("unexpected HTTP result: %+v", httpRes)
	}
}

func TestManifestStorageSlotsAndPrepareMigrateContract(t *testing.T) {
	root := repoRootForContractTest(t)
	raw, err := os.ReadFile(filepath.Join(root, "berth", "berth-plugin.json"))
	if err != nil {
		t.Fatalf("read berth-plugin.json: %v", err)
	}
	var manifest struct {
		StorageSlots []struct {
			Name            string `json:"name"`
			Tier            string `json:"tier"`
			Env             string `json:"env"`
			Description     string `json:"description"`
			EstSizeMB       int    `json:"est_size_mb"`
			ContainsSecrets bool   `json:"contains_secrets"`
			Adoptable       bool   `json:"adoptable"`
		} `json:"storage_slots"`
		Sidecar struct {
			Methods     []string `json:"methods"`
			ReadMethods []string `json:"read_methods"`
			MethodMeta  map[string]struct {
				Title         string `json:"title"`
				Consequence   string `json:"consequence"`
				Risk          string `json:"risk"`
				ConfirmPolicy string `json:"confirm_policy"`
			} `json:"method_meta"`
		} `json:"sidecar"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatalf("parse berth-plugin.json: %v", err)
	}

	if len(manifest.StorageSlots) != 3 {
		t.Fatalf("storage_slots count = %d, want 3", len(manifest.StorageSlots))
	}
	slotByName := map[string]int{}
	for i, s := range manifest.StorageSlots {
		slotByName[s.Name] = i
		if s.Description == "" {
			t.Errorf("slot %q missing description", s.Name)
		}
	}

	hot := manifest.StorageSlots[slotByName["hot"]]
	if hot.Tier != "hot" || hot.Env != EnvMistralHotDir || !hot.ContainsSecrets {
		t.Fatalf("unexpected hot slot: %+v", hot)
	}
	rt := manifest.StorageSlots[slotByName["runtime"]]
	if rt.Tier != "warm" || rt.Env != EnvMistralRuntimeDir || rt.EstSizeMB != 1600 || !rt.Adoptable {
		t.Fatalf("unexpected runtime slot: %+v", rt)
	}
	mdl := manifest.StorageSlots[slotByName["models"]]
	if mdl.Tier != "cold_bulk" || mdl.Env != EnvMistralModelsDir || mdl.EstSizeMB != 4096 || !mdl.Adoptable {
		t.Fatalf("unexpected models slot: %+v", mdl)
	}

	if !slices.Contains(manifest.Sidecar.Methods, "berth.prepare_migrate") {
		t.Fatal("berth.prepare_migrate missing from sidecar.methods")
	}
	if slices.Contains(manifest.Sidecar.ReadMethods, "berth.prepare_migrate") {
		t.Fatal("berth.prepare_migrate must NOT be in sidecar.read_methods")
	}
	meta, ok := manifest.Sidecar.MethodMeta["berth.prepare_migrate"]
	if !ok {
		t.Fatal("berth.prepare_migrate missing from sidecar.method_meta")
	}
	if meta.Risk != RiskLocalAction || meta.ConfirmPolicy != PolicyOncePerPlugin || meta.Title == "" || meta.Consequence == "" {
		t.Fatalf("unexpected berth.prepare_migrate meta: %+v", meta)
	}
}
