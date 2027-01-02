package app

import (
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestResolveStorageDirsPrecedenceAndStandaloneFallback(t *testing.T) {
	base := t.TempDir()
	hotPrimary := filepath.Join(t.TempDir(), "hot-p", ".")
	hotFallback := filepath.Join(t.TempDir(), "hot-f")
	warmPrimary := filepath.Join(t.TempDir(), "warm-p", "sub", "..")
	warmFallback := filepath.Join(t.TempDir(), "warm-f")
	bulkPrimary := filepath.Join(t.TempDir(), "bulk-p")
	bulkFallback := filepath.Join(t.TempDir(), "bulk-f")

	envMap := func(m map[string]string) func(string) string {
		return func(k string) string { return m[k] }
	}

	// Standalone mode: all empty or whitespace -> all fall back to baseDir.
	standalone := ResolveStorageDirsWithEnv(base, envMap(map[string]string{
		EnvMistralHotDir:    "   ",
		EnvBerthStorageWarm: "",
	}))
	wantBase := filepath.Clean(base)
	if standalone.Hot != wantBase || standalone.Runtime != wantBase || standalone.Models != wantBase {
		t.Fatalf("standalone dirs = %+v, want all %q", standalone, wantBase)
	}

	// Berth fallback env vars apply when MISTRAL_*_DIR are unset.
	fallback := ResolveStorageDirsWithEnv(base, envMap(map[string]string{
		EnvBerthStorageHot:  hotFallback,
		EnvBerthStorageWarm: warmFallback,
		EnvBerthStorageBulk: bulkFallback,
	}))
	if fallback.Hot != filepath.Clean(hotFallback) ||
		fallback.Runtime != filepath.Clean(warmFallback) ||
		fallback.Models != filepath.Clean(bulkFallback) {
		t.Fatalf("fallback dirs = %+v", fallback)
	}

	// MISTRAL_*_DIR take precedence over BERTH_STORAGE_* and are cleaned.
	primary := ResolveStorageDirsWithEnv(base, envMap(map[string]string{
		EnvMistralHotDir:     " " + hotPrimary + " ",
		EnvBerthStorageHot:   hotFallback,
		EnvMistralRuntimeDir: warmPrimary,
		EnvBerthStorageWarm:  warmFallback,
		EnvMistralModelsDir:  bulkPrimary,
		EnvBerthStorageBulk:  bulkFallback,
	}))
	if primary.Hot != filepath.Clean(hotPrimary) ||
		primary.Runtime != filepath.Clean(warmPrimary) ||
		primary.Models != filepath.Clean(bulkPrimary) {
		t.Fatalf("primary dirs = %+v", primary)
	}
}

func TestAppSplitStoragePlacementAndTempCleanup(t *testing.T) {
	baseDir := t.TempDir()
	hotDir := filepath.Join(t.TempDir(), "hot")
	runtimeDir := filepath.Join(t.TempDir(), "runtime")
	modelsDir := filepath.Join(t.TempDir(), "models")

	t.Setenv(EnvMistralHotDir, hotDir)
	t.Setenv(EnvMistralRuntimeDir, runtimeDir)
	t.Setenv(EnvMistralModelsDir, modelsDir)

	a, err := New("127.0.0.1:0", baseDir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	defer a.Close()

	dirs := a.StorageDirs()
	if dirs.Hot != filepath.Clean(hotDir) || dirs.Runtime != filepath.Clean(runtimeDir) || dirs.Models != filepath.Clean(modelsDir) {
		t.Fatalf("unexpected App.StorageDirs: %+v", dirs)
	}

	// Hot files must land under hotDir, not baseDir.
	for _, name := range []string{"state.json", "secrets.json"} {
		if _, err := os.Stat(filepath.Join(hotDir, name)); err != nil {
			t.Errorf("expected %s in hotDir (%s): %v", name, hotDir, err)
		}
		if _, err := os.Stat(filepath.Join(baseDir, name)); !os.IsNotExist(err) {
			t.Errorf("unexpected %s in baseDir (%s)", name, baseDir)
		}
	}

	// CtlAdminToken and AcquireDataDirLock must honor MISTRAL_HOT_DIR.
	tok, err := CtlAdminToken(baseDir)
	if err != nil || tok == "" {
		t.Fatalf("CtlAdminToken failed under split storage: tok=%q err=%v", tok, err)
	}
	lock, err := AcquireDataDirLock(baseDir)
	if err != nil {
		t.Fatalf("AcquireDataDirLock failed: %v", err)
	}
	lock.Release()
	if _, err := os.Stat(filepath.Join(hotDir, "instance.lock")); err != nil {
		t.Fatalf("expected instance.lock in hotDir: %v", err)
	}

	// Logging must write manager.log to hotDir (lazily created on first log line).
	prevLogger := slog.Default()
	closer := a.EnableLogging()
	slog.Info("storage_paths_test.log_check")
	_ = closer.Close()
	slog.SetDefault(prevLogger)
	if _, err := os.Stat(filepath.Join(hotDir, "manager.log")); err != nil {
		t.Fatalf("expected manager.log in hotDir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(baseDir, "manager.log")); !os.IsNotExist(err) {
		t.Fatalf("unexpected manager.log in baseDir: %v", err)
	}

	// OCR supervisor directory must resolve under runtimeDir.
	sup := a.ensureOCRSupervisor()
	if sup.dir != filepath.Join(dirs.Runtime, "ocr") {
		t.Fatalf("ocr dir = %q, want %q", sup.dir, filepath.Join(dirs.Runtime, "ocr"))
	}

	// Temp storage scan & cleanup must cover downloads/models in modelsDir and engines/ocr in runtimeDir.
	dlPart := filepath.Join(modelsDir, "downloads", "model.part")
	engStage := filepath.Join(runtimeDir, "engines", "v1.staging")
	if err := os.MkdirAll(filepath.Dir(dlPart), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dlPart, []byte("123456"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(engStage, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(engStage, "bin"), []byte("abcd"), 0600); err != nil {
		t.Fatal(err)
	}

	summary := scanTempStorageDirs(dirs)
	if summary.PartialCount != 1 || summary.PartialBytes != 6 {
		t.Fatalf("partial = (%d, %d), want (1, 6)", summary.PartialCount, summary.PartialBytes)
	}
	if summary.StagingCount != 1 || summary.StagingBytes != 4 {
		t.Fatalf("staging = (%d, %d), want (1, 4)", summary.StagingCount, summary.StagingBytes)
	}
	if freed := cleanupTempStorageDirs(dirs, true); freed != 10 {
		t.Fatalf("freed = %d, want 10", freed)
	}

	// Persisted path resolution maps engines/ to Runtime and models/ to Models.
	engPath := filepath.Join(runtimeDir, "engines", "v1", "cpu", "mistralrs")
	mdlPath := filepath.Join(modelsDir, "models", "hy-mt", "v1", "model.gguf")
	if err := os.MkdirAll(filepath.Dir(engPath), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(engPath, []byte("e"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(mdlPath), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mdlPath, []byte("m"), 0600); err != nil {
		t.Fatal(err)
	}
	ps := persistedState{
		Config:    Config{Engine: engPath},
		Installed: []Installed{{Path: mdlPath}},
	}
	relativizePersistedPathsDirs(&ps, dirs)
	if !strings.HasPrefix(ps.Config.Engine, "engines/") {
		t.Fatalf("relativized engine = %q, want engines/...", ps.Config.Engine)
	}
	if !strings.HasPrefix(ps.Installed[0].Path, "models/") {
		t.Fatalf("relativized model = %q, want models/...", ps.Installed[0].Path)
	}
	resolvePersistedPathsDirs(&ps, dirs)
	if ps.Config.Engine != engPath || ps.Installed[0].Path != mdlPath {
		t.Fatalf("resolved paths mismatch: engine=%q model=%q", ps.Config.Engine, ps.Installed[0].Path)
	}

	// Sensitive local path guard must block all three tier directories.
	if _, _, err := validateReadableLocalPathDirs(filepath.Join(hotDir, "secrets.json"), false, a.sensitiveStorageDirs()...); err == nil {
		t.Fatal("expected secrets.json inside hotDir to be rejected")
	}
	if _, _, err := validateReadableLocalPathDirs(mdlPath, false, a.sensitiveStorageDirs()...); err == nil {
		t.Fatal("expected model file inside modelsDir to be rejected")
	}
}
