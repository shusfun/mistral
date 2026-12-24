package safefs

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func randomProbeSuffix(t *testing.T) string {
	t.Helper()
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b[:])
}

func TestNegativeOutsideSandboxBlocked(t *testing.T) {
	outsideBase := filepath.Dir(os.TempDir())
	if root := os.Getenv(EnvSandboxRoot); root != "" {
		outsideBase = filepath.Dir(root)
	}
	probeDir := filepath.Join(outsideBase, "sandbox-gate-probe-"+randomProbeSuffix(t))
	probeFile := filepath.Join(probeDir, "x")
	if _, err := os.Stat(probeDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("probe path unexpectedly exists before test: %s (%v)", probeDir, err)
	}
	if err := Remove(probeFile); !errors.Is(err, ErrOutsideSandbox) && !errors.Is(err, ErrTestSandboxMissing) {
		t.Fatalf("Remove outside sandbox expected block error, got: %v", err)
	}
	if err := RemoveAll(probeDir); !errors.Is(err, ErrOutsideSandbox) && !errors.Is(err, ErrTestSandboxMissing) {
		t.Fatalf("RemoveAll outside sandbox expected block error, got: %v", err)
	}
	inside := filepath.Join(t.TempDir(), "inside.txt")
	if err := Rename(inside, probeFile); !errors.Is(err, ErrOutsideSandbox) && !errors.Is(err, ErrTestSandboxMissing) {
		t.Fatalf("Rename destination outside sandbox expected block error, got: %v", err)
	}
	if err := Rename(probeFile, inside); !errors.Is(err, ErrOutsideSandbox) && !errors.Is(err, ErrTestSandboxMissing) {
		t.Fatalf("Rename source outside sandbox expected block error, got: %v", err)
	}
	if err := ReplaceFile(inside, probeFile); !errors.Is(err, ErrOutsideSandbox) && !errors.Is(err, ErrTestSandboxMissing) {
		t.Fatalf("ReplaceFile destination outside sandbox expected block error, got: %v", err)
	}
	if _, err := os.Stat(probeDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("probe path exists after test: %s (%v)", probeDir, err)
	}
}

func TestNegativeRegistryWriteBlocked(t *testing.T) {
	if err := ValidateRegistryWrite(); !errors.Is(err, ErrRegistryWriteBlocked) && !errors.Is(err, ErrTestSandboxMissing) {
		t.Fatalf("ValidateRegistryWrite expected block error, got: %v", err)
	}
	if err := SetWindowsRunValue(`Software\Microsoft\Windows\CurrentVersion\Run`, "mistral-probe", "probe.exe", true); !errors.Is(err, ErrRegistryWriteBlocked) && !errors.Is(err, ErrTestSandboxMissing) {
		t.Fatalf("SetWindowsRunValue(true) expected block error, got: %v", err)
	}
	if err := SetWindowsRunValue(`Software\Microsoft\Windows\CurrentVersion\Run`, "mistral-probe", "", false); !errors.Is(err, ErrRegistryWriteBlocked) && !errors.Is(err, ErrTestSandboxMissing) {
		t.Fatalf("SetWindowsRunValue(false) expected block error, got: %v", err)
	}
}

func TestNegativeTrashBlocked(t *testing.T) {
	cases := []string{
		`C:\$Recycle.Bin\S-1-5-21\file.txt`,
		`C:\$RECYCLE.BIN\item`,
		`/Users/demo/.Trash/file`,
		`/Volumes/Data/.Trashes/501/file`,
		`/home/demo/.local/share/Trash/files/a`,
		`/home/demo/.LOCAL/SHARE/TRASH/info/a.trashinfo`,
	}
	for _, p := range cases {
		if err := ValidateTrashPath(p); !errors.Is(err, ErrTrashBlocked) && !errors.Is(err, ErrTestSandboxMissing) {
			t.Fatalf("ValidateTrashPath(%q) expected block error, got: %v", p, err)
		}
		if err := Trash(p); !errors.Is(err, ErrTrashBlocked) && !errors.Is(err, ErrTestSandboxMissing) {
			t.Fatalf("Trash(%q) expected block error, got: %v", p, err)
		}
		if err := Remove(p); err == nil {
			t.Fatalf("Remove(%q) expected error, got nil", p)
		}
	}
	// Even a trash path inside sandbox root must be rejected.
	inSandboxTrash := filepath.Join(t.TempDir(), ".Trash", "item")
	if err := Remove(inSandboxTrash); !errors.Is(err, ErrTrashBlocked) && !errors.Is(err, ErrTestSandboxMissing) {
		t.Fatalf("Remove(%q) inside sandbox trash expected block error, got: %v", inSandboxTrash, err)
	}
}

func TestNegativeMissingSandboxRootFailsClosed(t *testing.T) {
	t.Setenv(EnvSandboxRoot, "")
	target := filepath.Join(t.TempDir(), "file.txt")
	for name, err := range map[string]error{
		"ValidatePath":          ValidatePath(target),
		"Remove":                Remove(target),
		"RemoveAll":             RemoveAll(target),
		"Rename":                Rename(target, target+".new"),
		"ReplaceFile":           ReplaceFile(target, target+".new"),
		"Trash":                 Trash(target),
		"ValidateRegistryWrite": ValidateRegistryWrite(),
	} {
		if !errors.Is(err, ErrTestSandboxMissing) || !strings.Contains(err.Error(), "测试未经沙箱入口启动") {
			t.Fatalf("%s expected ErrTestSandboxMissing, got: %v", name, err)
		}
	}
}

func TestCheckPathPureWindowsAndPOSIX(t *testing.T) {
	identity := func(p string) (string, error) { return p, nil }
	winRoot := `C:\Temp\mistral-test-sandbox-1-abcd`
	posixRoot := `/tmp/mistral-test-sandbox-1-abcd`

	winCases := []struct {
		name    string
		target  string
		wantErr error
	}{
		{"inside", `C:\Temp\mistral-test-sandbox-1-abcd\appdata\file.txt`, nil},
		{"inside_case_insensitive", `c:\temp\MISTRAL-TEST-SANDBOX-1-ABCD\local\a`, nil},
		{"root_itself_blocked", winRoot, ErrOutsideSandbox},
		{"prefix_collision", `C:\Temp\mistral-test-sandbox-1-abcd-evil\a`, ErrOutsideSandbox},
		{"dotdot_escape", `C:\Temp\mistral-test-sandbox-1-abcd\..\real\a`, ErrOutsideSandbox},
		{"extended_prefix", `\\?\C:\Temp\mistral-test-sandbox-1-abcd\a`, ErrUnsafePath},
		{"device_prefix", `\\.\C:\Temp\mistral-test-sandbox-1-abcd\a`, ErrUnsafePath},
		{"unc_path", `\\server\share\mistral-test-sandbox-1-abcd\a`, ErrUnsafePath},
		{"slash_unc", `//server/share/a`, ErrUnsafePath},
		{"nul_byte", "C:\\Temp\\mistral-test-sandbox-1-abcd\\a\x00b", ErrUnsafePath},
		{"different_drive", `D:\Temp\mistral-test-sandbox-1-abcd\a`, ErrOutsideSandbox},
		{"recycle_bin", `C:\Temp\mistral-test-sandbox-1-abcd\$Recycle.Bin\a`, ErrTrashBlocked},
		{"trash_dir", `C:\Temp\mistral-test-sandbox-1-abcd\.Trash\a`, ErrTrashBlocked},
	}
	for _, tc := range winCases {
		err := CheckPathPure(tc.target, winRoot, true, identity)
		if tc.wantErr == nil && err != nil {
			t.Errorf("win/%s: unexpected error for %q: %v", tc.name, tc.target, err)
		}
		if tc.wantErr != nil && !errors.Is(err, tc.wantErr) {
			t.Errorf("win/%s: target %q expected %v, got %v", tc.name, tc.target, tc.wantErr, err)
		}
	}

	posixCases := []struct {
		name    string
		target  string
		wantErr error
	}{
		{"inside", `/tmp/mistral-test-sandbox-1-abcd/home/a`, nil},
		{"root_itself_blocked", posixRoot, ErrOutsideSandbox},
		{"prefix_collision", `/tmp/mistral-test-sandbox-1-abcd2/a`, ErrOutsideSandbox},
		{"dotdot_escape", `/tmp/mistral-test-sandbox-1-abcd/home/../../etc/passwd`, ErrOutsideSandbox},
		{"backslash_dotdot", `/tmp/mistral-test-sandbox-1-abcd\..\etc\passwd`, ErrOutsideSandbox},
		{"double_slash_unc", `//server/share/a`, ErrUnsafePath},
		{"xdg_trash", `/tmp/mistral-test-sandbox-1-abcd/.local/share/Trash/files/a`, ErrTrashBlocked},
		{"dot_trashes", `/tmp/mistral-test-sandbox-1-abcd/.Trashes/501/a`, ErrTrashBlocked},
	}
	for _, tc := range posixCases {
		err := CheckPathPure(tc.target, posixRoot, false, identity)
		if tc.wantErr == nil && err != nil {
			t.Errorf("posix/%s: unexpected error for %q: %v", tc.name, tc.target, err)
		}
		if tc.wantErr != nil && !errors.Is(err, tc.wantErr) {
			t.Errorf("posix/%s: target %q expected %v, got %v", tc.name, tc.target, tc.wantErr, err)
		}
	}

	// Symlink escape simulation: ancestor resolves outside sandbox root.
	escapeResolve := func(p string) (string, error) {
		if strings.HasPrefix(p, `/tmp/mistral-test-sandbox-1-abcd/link`) {
			return `/Users/real/data` + strings.TrimPrefix(p, `/tmp/mistral-test-sandbox-1-abcd/link`), nil
		}
		return p, nil
	}
	if err := CheckPathPure(`/tmp/mistral-test-sandbox-1-abcd/link/secret`, posixRoot, false, escapeResolve); !errors.Is(err, ErrOutsideSandbox) {
		t.Fatalf("symlink escape expected ErrOutsideSandbox, got: %v", err)
	}
}

func TestNegativePluginModeBlocksAutostart(t *testing.T) {
	SetPluginMode(true)
	t.Cleanup(func() { SetPluginMode(false) })

	if err := SetWindowsRunValue(`Software\Microsoft\Windows\CurrentVersion\Run`, "mistral", "mistral.exe --tray", true); !errors.Is(err, ErrPluginModeAutostartBlocked) {
		t.Fatalf("SetWindowsRunValue(true) in plugin mode = %v, want ErrPluginModeAutostartBlocked", err)
	}
	if err := SetWindowsRunValue(`Software\Microsoft\Windows\CurrentVersion\Run`, "mistral", "", false); !errors.Is(err, ErrPluginModeAutostartBlocked) {
		t.Fatalf("SetWindowsRunValue(false) in plugin mode = %v, want ErrPluginModeAutostartBlocked", err)
	}

	plist := filepath.Join(t.TempDir(), "Library", "LaunchAgents", "com.shusfun.mistral.plist")
	if err := WriteFile(plist, []byte("plist"), 0644); !errors.Is(err, ErrPluginModeAutostartBlocked) {
		t.Fatalf("WriteFile LaunchAgents in plugin mode = %v, want ErrPluginModeAutostartBlocked", err)
	}
	if err := Remove(plist); !errors.Is(err, ErrPluginModeAutostartBlocked) {
		t.Fatalf("Remove LaunchAgents in plugin mode = %v, want ErrPluginModeAutostartBlocked", err)
	}
	src := filepath.Join(t.TempDir(), "tmp.plist")
	if err := Rename(src, plist); !errors.Is(err, ErrPluginModeAutostartBlocked) {
		t.Fatalf("Rename into LaunchAgents in plugin mode = %v, want ErrPluginModeAutostartBlocked", err)
	}
	if !IsGuardError(ErrPluginModeAutostartBlocked) {
		t.Fatal("ErrPluginModeAutostartBlocked must be recognized by IsGuardError")
	}
}
