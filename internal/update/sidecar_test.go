package update

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func baseApplyReqForTest(dir string) ApplyRequest {
	targetName := "mistral.exe"
	exeRel := targetName
	if runtime.GOOS == "darwin" {
		targetName = "mistral.app"
		exeRel = filepath.Join(targetName, "Contents", "MacOS", "mistral")
	}
	target := filepath.Join(dir, targetName)
	return ApplyRequest{
		Target:     target,
		Staged:     target + ".next",
		Executable: filepath.Join(dir, exeRel),
		HealthURL:  "http://127.0.0.1:19820/healthz",
		Version:    "v9.0.0",
		StateFile:  filepath.Join(dir, "update-status.json"),
	}
}

func TestValidateSidecarsRejectsInvalidPaths(t *testing.T) {
	dir := t.TempDir()
	otherDir := t.TempDir()
	subDir := filepath.Join(dir, "sub")
	if err := os.MkdirAll(subDir, 0700); err != nil {
		t.Fatal(err)
	}
	baseReq := baseApplyReqForTest(dir)

	cases := []struct {
		name     string
		sidecars []string
		wantErr  string
	}{
		{"whitelist_ok_exe", []string{filepath.Join(dir, "mistralctl.exe")}, ""},
		{"whitelist_ok_plain", []string{filepath.Join(dir, "mistralctl")}, ""},
		{"empty_entry", []string{""}, "invalid_update_sidecar"},
		{"outside_whitelist", []string{filepath.Join(dir, "other.exe")}, "invalid_update_sidecar"},
		{"wrong_case_or_suffix", []string{filepath.Join(dir, "mistralctl.exe.bak")}, "invalid_update_sidecar"},
		{"different_dir", []string{filepath.Join(otherDir, "mistralctl.exe")}, "invalid_update_sidecar"},
		{"subdir", []string{filepath.Join(subDir, "mistralctl.exe")}, "invalid_update_sidecar"},
		{"relative_traversal", []string{filepath.Join("..", "mistralctl.exe")}, "invalid_update_sidecar"},
		{"abs_traversal_sub", []string{dir + string(filepath.Separator) + "sub" + string(filepath.Separator) + ".." + string(filepath.Separator) + "mistralctl.exe"}, "invalid_update_sidecar"},
		{"abs_traversal_parent", []string{dir + string(filepath.Separator) + ".." + string(filepath.Separator) + filepath.Base(dir) + string(filepath.Separator) + "mistralctl.exe"}, "invalid_update_sidecar"},
		{"duplicate", []string{filepath.Join(dir, "mistralctl.exe"), filepath.Join(dir, "mistralctl.exe")}, "invalid_update_sidecar"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := baseReq
			req.Sidecars = tc.sidecars
			err := validateRequest(req)
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if err == nil || err.Error() != tc.wantErr {
				t.Fatalf("err = %v, want %s", err, tc.wantErr)
			}
		})
	}
}

func TestValidateSidecarsRejectsSymlinks(t *testing.T) {
	dir := t.TempDir()
	realFile := filepath.Join(dir, "real.bin")
	if err := os.WriteFile(realFile, []byte("real"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, targetRel := range []string{"mistralctl.exe", "mistralctl.exe.next", "mistralctl.exe.previous"} {
		t.Run(targetRel, func(t *testing.T) {
			caseDir := t.TempDir()
			req := baseApplyReqForTest(caseDir)
			sidecar := filepath.Join(caseDir, "mistralctl.exe")
			req.Sidecars = []string{sidecar}
			linkPath := filepath.Join(caseDir, targetRel)
			if err := os.Symlink(realFile, linkPath); err != nil {
				t.Skipf("symlink creation unavailable in this environment: %v", err)
			}
			if err := validateRequest(req); err == nil || err.Error() != "update_link_rejected" {
				t.Fatalf("expected update_link_rejected for %s, got %v", targetRel, err)
			}
		})
	}
}

func TestApplyRollbackRestoresSidecarAndMainTarget(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("windows .exe sidecar replacement test")
	}
	dir := t.TempDir()
	target := filepath.Join(dir, "mistral.exe")
	sidecar := filepath.Join(dir, "mistralctl.exe")

	if err := os.WriteFile(target, []byte("old-mistral"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target+".next", []byte("corrupt-new-mistral"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sidecar, []byte("old-mistralctl"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sidecar+".next", []byte("new-mistralctl"), 0700); err != nil {
		t.Fatal(err)
	}

	req := ApplyRequest{
		Target:     target,
		Staged:     target + ".next",
		Sidecars:   []string{sidecar},
		Executable: target,
		HealthURL:  "http://127.0.0.1:19820/healthz",
		Version:    "v9.0.0",
		StateFile:  filepath.Join(dir, "update-status.json"),
	}
	if err := Apply(req); err == nil {
		t.Fatal("expected Apply to fail on corrupt new executable")
	}

	gotTarget, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("read target: %v", err)
	}
	if string(gotTarget) != "old-mistral" {
		t.Fatalf("target = %q, want old-mistral", gotTarget)
	}
	gotSidecar, err := os.ReadFile(sidecar)
	if err != nil {
		t.Fatalf("read sidecar: %v", err)
	}
	if string(gotSidecar) != "old-mistralctl" {
		t.Fatalf("sidecar = %q, want old-mistralctl", gotSidecar)
	}
}

func TestApplyRollsBackSidecarWhenSecondSidecarFails(t *testing.T) {
	dir := t.TempDir()
	req := baseApplyReqForTest(dir)
	if err := os.MkdirAll(filepath.Dir(req.Executable), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(req.Executable, []byte("old-main"), 0700); err != nil {
		t.Fatal(err)
	}
	s1 := filepath.Join(dir, "mistralctl.exe")
	s2 := filepath.Join(dir, "mistralctl")
	if err := os.WriteFile(s1, []byte("old-s1"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(s1+".next", []byte("new-s1"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(s2, []byte("old-s2"), 0700); err != nil {
		t.Fatal(err)
	}
	// s2.next is intentionally missing so second sidecar replacement fails.
	req.Sidecars = []string{s1, s2}

	if err := Apply(req); err == nil {
		t.Fatal("expected Apply to fail when second sidecar staged file is missing")
	}
	gotS1, err := os.ReadFile(s1)
	if err != nil {
		t.Fatal(err)
	}
	if string(gotS1) != "old-s1" {
		t.Fatalf("sidecar1 = %q, want old-s1", gotS1)
	}
	gotMain, err := os.ReadFile(req.Executable)
	if err != nil {
		t.Fatal(err)
	}
	if string(gotMain) != "old-main" {
		t.Fatalf("main = %q, want old-main", gotMain)
	}
	state, err := os.ReadFile(req.StateFile)
	if err != nil {
		t.Fatal(err)
	}
	if string(state) == "" || !containsString(string(state), "rolled_back") {
		t.Fatalf("state = %q, want rolled_back", state)
	}
}

func TestApplyRemovesNewSidecarOnRollbackWhenPreviouslyAbsent(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("windows .exe sidecar replacement test")
	}
	dir := t.TempDir()
	target := filepath.Join(dir, "mistral.exe")
	sidecar := filepath.Join(dir, "mistralctl.exe")

	if err := os.WriteFile(target, []byte("old-mistral"), 0700); err != nil {
		t.Fatal(err)
	}
	// target.next intentionally missing so main replacement fails after sidecar is staged.
	if err := os.WriteFile(sidecar+".next", []byte("new-mistralctl"), 0700); err != nil {
		t.Fatal(err)
	}

	req := ApplyRequest{
		Target:     target,
		Staged:     target + ".next",
		Sidecars:   []string{sidecar},
		Executable: target,
		HealthURL:  "http://127.0.0.1:19820/healthz",
		Version:    "v9.0.0",
		StateFile:  filepath.Join(dir, "update-status.json"),
	}
	if err := Apply(req); err == nil {
		t.Fatal("expected Apply to fail when target.next is missing")
	}
	if _, err := os.Stat(sidecar); !os.IsNotExist(err) {
		t.Fatalf("expected newly installed sidecar to be removed on rollback, stat err=%v", err)
	}
	gotTarget, err := os.ReadFile(target)
	if err != nil || string(gotTarget) != "old-mistral" {
		t.Fatalf("target = %q err=%v, want old-mistral", gotTarget, err)
	}
}

func containsString(s, substr string) bool {
	return len(substr) == 0 || len(s) >= len(substr) && (s == substr || containsString(s[1:], substr) || s[:len(substr)] == substr)
}
