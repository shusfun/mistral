package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/shusfun/mistral/internal/update"
)

func TestUpdaterRejectsTamperedSidecar(t *testing.T) {
	binDir := t.TempDir()
	exeName := "mistral-updater"
	if runtime.GOOS == "windows" {
		exeName += ".exe"
	}
	bin := filepath.Join(binDir, exeName)
	build := exec.Command("go", "build", "-tags", "mistral_testsandbox", "-o", bin, ".")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build updater: %v\n%s", err, out)
	}

	dir := t.TempDir()
	targetName := "mistral.exe"
	exe := filepath.Join(dir, targetName)
	if runtime.GOOS == "darwin" {
		targetName = "mistral.app"
		exe = filepath.Join(dir, targetName, "Contents", "MacOS", "mistral")
	}
	target := filepath.Join(dir, targetName)
	req := update.ApplyRequest{
		Target:     target,
		Staged:     target + ".next",
		Sidecars:   []string{filepath.Join(dir, "evil.exe")},
		Executable: exe,
		HealthURL:  "http://127.0.0.1:19820/healthz",
		Version:    "v9.0.0",
		StateFile:  filepath.Join(dir, "update-status.json"),
	}
	data, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	reqPath := filepath.Join(dir, "apply.json")
	if err := os.WriteFile(reqPath, data, 0600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, "-request", reqPath)
	out, err := cmd.CombinedOutput()
	if err == nil {
		t.Fatalf("expected updater to reject tampered sidecar, got exit 0 (out=%q)", out)
	}
	if !strings.Contains(string(out), "invalid_update_sidecar") {
		t.Fatalf("unexpected updater error output: %q", out)
	}
}
