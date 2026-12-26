package app

import (
	"archive/zip"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func createTestUpdateZip(t *testing.T, zipPath string, files map[string]string) {
	t.Helper()
	f, err := os.Create(zipPath)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	w := zip.NewWriter(f)
	for name, content := range files {
		out, err := w.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := out.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestStageUpdateArchiveWithAndWithoutMistralctl(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("windows zip layout test")
	}

	t.Run("with_mistralctl", func(t *testing.T) {
		dir := t.TempDir()
		updatesDir := filepath.Join(dir, "updates")
		if err := os.MkdirAll(updatesDir, 0700); err != nil {
			t.Fatal(err)
		}
		zipPath := filepath.Join(updatesDir, "v9.0.0.update.zip")
		createTestUpdateZip(t, zipPath, map[string]string{
			"mistral.exe":         "new-mistral",
			"mistral-updater.exe": "new-updater",
			"mistralctl.exe":      "new-mistralctl",
		})
		target := filepath.Join(dir, "mistral.exe")
		stage, helper, sidecars, err := stageUpdateArchive(zipPath, target, updatesDir, "op1")
		if err != nil {
			t.Fatalf("stageUpdateArchive: %v", err)
		}
		wantSidecar := filepath.Join(dir, "mistralctl.exe")
		if len(sidecars) != 1 || sidecars[0] != wantSidecar {
			t.Fatalf("sidecars = %v, want [%s]", sidecars, wantSidecar)
		}
		if stage != target+".next" {
			t.Fatalf("stage = %q, want %q", stage, target+".next")
		}
		if b, err := os.ReadFile(stage); err != nil || string(b) != "new-mistral" {
			t.Fatalf("stage content = %q err=%v", b, err)
		}
		if b, err := os.ReadFile(wantSidecar + ".next"); err != nil || string(b) != "new-mistralctl" {
			t.Fatalf("sidecar stage content = %q err=%v", b, err)
		}
		if b, err := os.ReadFile(helper); err != nil || string(b) != "new-updater" {
			t.Fatalf("helper content = %q err=%v", b, err)
		}
		if _, err := os.Stat(filepath.Join(dir, ".mistral-unpack")); !os.IsNotExist(err) {
			t.Fatalf("unpack directory was not removed: %v", err)
		}
	})

	t.Run("without_mistralctl_legacy_zip", func(t *testing.T) {
		dir := t.TempDir()
		updatesDir := filepath.Join(dir, "updates")
		if err := os.MkdirAll(updatesDir, 0700); err != nil {
			t.Fatal(err)
		}
		zipPath := filepath.Join(updatesDir, "v9.0.0.update.zip")
		createTestUpdateZip(t, zipPath, map[string]string{
			"mistral.exe":         "new-mistral",
			"mistral-updater.exe": "new-updater",
		})
		target := filepath.Join(dir, "mistral.exe")
		stage, helper, sidecars, err := stageUpdateArchive(zipPath, target, updatesDir, "op2")
		if err != nil {
			t.Fatalf("stageUpdateArchive legacy: %v", err)
		}
		if len(sidecars) != 0 {
			t.Fatalf("expected no sidecars for legacy zip, got %v", sidecars)
		}
		if b, err := os.ReadFile(stage); err != nil || string(b) != "new-mistral" {
			t.Fatalf("stage content = %q err=%v", b, err)
		}
		if b, err := os.ReadFile(helper); err != nil || string(b) != "new-updater" {
			t.Fatalf("helper content = %q err=%v", b, err)
		}
		if _, err := os.Stat(filepath.Join(dir, "mistralctl.exe.next")); !os.IsNotExist(err) {
			t.Fatalf("unexpected mistralctl.exe.next for legacy zip: %v", err)
		}
	})

	t.Run("missing_helper_cleans_staged_sidecar", func(t *testing.T) {
		dir := t.TempDir()
		updatesDir := filepath.Join(dir, "updates")
		if err := os.MkdirAll(updatesDir, 0700); err != nil {
			t.Fatal(err)
		}
		zipPath := filepath.Join(updatesDir, "v9.0.0.update.zip")
		createTestUpdateZip(t, zipPath, map[string]string{
			"mistral.exe":    "new-mistral",
			"mistralctl.exe": "new-mistralctl",
		})
		target := filepath.Join(dir, "mistral.exe")
		if _, _, _, err := stageUpdateArchive(zipPath, target, updatesDir, "op3"); err == nil {
			t.Fatal("expected error when helper is missing")
		}
		if _, err := os.Stat(filepath.Join(dir, "mistralctl.exe.next")); !os.IsNotExist(err) {
			t.Fatalf("expected mistralctl.exe.next cleanup on error, stat err=%v", err)
		}
	})
}
