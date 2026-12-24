package testsandbox

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/shusfun/mistral/internal/safefs"
)

var clearedAccountEnvVars = []string{
	"HF_TOKEN",
	"HUGGING_FACE_HUB_TOKEN",
	"MISTRAL_API_KEY",
	"OPENAI_API_KEY",
	"UPDATE_SIGNING_KEY",
	"UPDATE_PUBLIC_KEY",
}

func randomSuffix() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

func preserveBuildCaches(origHome string) {
	goKeys := []string{"GOCACHE", "GOMODCACHE", "GOPATH"}
	needGoEnv := false
	for _, k := range goKeys {
		v := os.Getenv(k)
		if v == "" {
			needGoEnv = true
		} else if !filepath.IsAbs(v) {
			if abs, err := filepath.Abs(v); err == nil {
				_ = os.Setenv(k, abs)
			}
		}
	}
	if needGoEnv {
		if out, err := exec.Command("go", append([]string{"env"}, goKeys...)...).Output(); err == nil {
			lines := strings.Split(strings.ReplaceAll(string(out), "\r\n", "\n"), "\n")
			for i, k := range goKeys {
				if os.Getenv(k) != "" || i >= len(lines) {
					continue
				}
				val := strings.TrimSpace(lines[i])
				if val == "" {
					continue
				}
				if abs, e := filepath.Abs(val); e == nil {
					_ = os.Setenv(k, abs)
				}
			}
		}
	}
	if v := os.Getenv("CARGO_HOME"); v != "" {
		if abs, err := filepath.Abs(v); err == nil {
			_ = os.Setenv("CARGO_HOME", abs)
		}
	} else if origHome != "" {
		_ = os.Setenv("CARGO_HOME", filepath.Join(origHome, ".cargo"))
	}
	if v := os.Getenv("RUSTUP_HOME"); v != "" {
		if abs, err := filepath.Abs(v); err == nil {
			_ = os.Setenv("RUSTUP_HOME", abs)
		}
	} else if origHome != "" {
		_ = os.Setenv("RUSTUP_HOME", filepath.Join(origHome, ".rustup"))
	}
	if v := os.Getenv("CARGO_TARGET_DIR"); v != "" {
		if abs, err := filepath.Abs(v); err == nil {
			_ = os.Setenv("CARGO_TARGET_DIR", abs)
		}
	}
}

func setupSandbox() (string, error) {
	origTmp := os.TempDir()
	origHome, _ := os.UserHomeDir()
	preserveBuildCaches(origHome)

	suffix, err := randomSuffix()
	if err != nil {
		return "", err
	}
	root := filepath.Join(origTmp, fmt.Sprintf("%s%d-%s", safefs.SandboxPrefix, os.Getpid(), suffix))
	if err := os.MkdirAll(root, 0700); err != nil {
		return "", err
	}
	if abs, err := filepath.Abs(root); err == nil {
		root = abs
	}
	if realRoot, err := filepath.EvalSymlinks(root); err == nil {
		root = realRoot
	}

	dirs := map[string]string{
		"APPDATA":         filepath.Join(root, "appdata"),
		"LOCALAPPDATA":    filepath.Join(root, "localappdata"),
		"USERPROFILE":     filepath.Join(root, "userprofile"),
		"HOME":            filepath.Join(root, "home"),
		"XDG_CONFIG_HOME": filepath.Join(root, "xdg", "config"),
		"XDG_DATA_HOME":   filepath.Join(root, "xdg", "data"),
		"XDG_CACHE_HOME":  filepath.Join(root, "xdg", "cache"),
		"XDG_STATE_HOME":  filepath.Join(root, "xdg", "state"),
		"XDG_RUNTIME_DIR": filepath.Join(root, "xdg", "runtime"),
		"TMP":             filepath.Join(root, "tmp"),
		"TEMP":            filepath.Join(root, "tmp"),
		"TMPDIR":          filepath.Join(root, "tmp"),
		"GOTMPDIR":        filepath.Join(root, "tmp"),
	}
	for _, dir := range dirs {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return root, err
		}
	}
	if err := os.Setenv(safefs.EnvSandboxRoot, root); err != nil {
		return root, err
	}
	for k, v := range dirs {
		if err := os.Setenv(k, v); err != nil {
			return root, err
		}
	}
	if runtime.GOOS == "windows" {
		userProfile := dirs["USERPROFILE"]
		vol := filepath.VolumeName(userProfile)
		rest := strings.TrimPrefix(userProfile, vol)
		if err := os.Setenv("HOMEDRIVE", vol); err != nil {
			return root, err
		}
		if err := os.Setenv("HOMEPATH", rest); err != nil {
			return root, err
		}
	}
	for _, k := range clearedAccountEnvVars {
		_ = os.Unsetenv(k)
	}
	return root, nil
}

// Main redirects all user/temp directories into an isolated temp root, runs m, and cleans up via safefs.
func Main(m *testing.M) {
	MainWith(m, nil)
}

// MainWith runs an optional package setup hook inside the redirected sandbox before m.Run().
func MainWith(m *testing.M, setup func() (func(), error)) {
	root, err := setupSandbox()
	if err != nil {
		fmt.Fprintf(os.Stderr, "testsandbox: setup failed: %v\n", err)
		os.Exit(2)
	}
	cleanup := func() {}
	if setup != nil {
		fn, sErr := setup()
		if sErr != nil {
			_ = safefs.RemoveSandboxRoot(root)
			fmt.Fprintf(os.Stderr, "testsandbox: hook setup failed: %v\n", sErr)
			os.Exit(2)
		}
		if fn != nil {
			cleanup = fn
		}
	}
	code := m.Run()
	cleanup()
	if err := safefs.RemoveSandboxRoot(root); err != nil {
		fmt.Fprintf(os.Stderr, "testsandbox: cleanup failed: %v\n", err)
	}
	os.Exit(code)
}
