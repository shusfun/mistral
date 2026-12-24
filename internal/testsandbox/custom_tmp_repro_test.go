package testsandbox_test

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/shusfun/mistral/internal/safefs"
)

func TestReproCustomTmpWithTrailingSeparator(t *testing.T) {
	if os.Getenv("MISTRAL_SANDBOX_HELPER") == "1" {
		td := t.TempDir()
		probe := filepath.Join(td, "temp-delete-probe.txt")
		if err := os.WriteFile(probe, []byte("probe"), 0600); err != nil {
			t.Fatalf("WriteFile(%q) failed: %v", probe, err)
		}
		if err := safefs.Remove(probe); err != nil {
			t.Fatalf("safefs.Remove(%q) failed (sandboxRoot=%q): %v", probe, os.Getenv(safefs.EnvSandboxRoot), err)
		}
		return
	}

	customTmp := filepath.Join(t.TempDir(), "custom-tmp")
	if err := os.MkdirAll(customTmp, 0700); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS == "windows" && len(customTmp) >= 2 && customTmp[1] == ':' {
		customTmp = strings.ToUpper(customTmp[:1]) + customTmp[1:]
	}
	if !strings.HasSuffix(customTmp, string(filepath.Separator)) {
		customTmp += string(filepath.Separator)
	}

	cmd := exec.Command(os.Args[0], "-test.v", "-test.run=^TestReproCustomTmpWithTrailingSeparator$")
	var env []string
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		switch strings.ToUpper(k) {
		case "TMP", "TEMP", "TMPDIR", "GOTMPDIR", strings.ToUpper(safefs.EnvSandboxRoot):
			continue
		}
		env = append(env, kv)
	}
	env = append(env,
		"MISTRAL_SANDBOX_HELPER=1",
		"TMP="+customTmp,
		"TEMP="+customTmp,
		"TMPDIR="+customTmp,
		"GOTMPDIR="+customTmp,
	)
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("subprocess with custom TMP=%q failed: %v\n%s", customTmp, err, string(out))
	}
}
