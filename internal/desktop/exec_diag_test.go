package desktop

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestExecDiagHelper(t *testing.T) {
	if os.Getenv("MISTRAL_EXEC_DIAG_HELPER") != "1" {
		return
	}
	_, _ = fmt.Fprint(os.Stderr, os.Getenv("MISTRAL_EXEC_DIAG_STDERR"))
	os.Exit(42)
}

func TestBoundedStderrBufferTruncates(t *testing.T) {
	b := &boundedStderrBuffer{limit: 8}
	n, err := b.Write([]byte("1234567890"))
	if err != nil || n != 10 {
		t.Fatalf("Write = (%d, %v), want (10, nil)", n, err)
	}
	if got := b.String(); got != "12345678...(truncated)" {
		t.Fatalf("String() = %q, want truncated prefix", got)
	}
}

func TestRunCmdWithStderrPreservesExitCodeAndStderr(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, "-test.run=^TestExecDiagHelper$")
	cmd.Env = append(os.Environ(),
		"MISTRAL_EXEC_DIAG_HELPER=1",
		"MISTRAL_EXEC_DIAG_STDERR=boom-stderr-detail",
	)
	runErr := runCmdWithStderr(cmd)
	if runErr == nil {
		t.Fatal("expected non-zero exit error")
	}
	var exitErr *exec.ExitError
	if !errors.As(runErr, &exitErr) || exitErr.ExitCode() != 42 {
		t.Fatalf("expected ExitError code 42, got %v", runErr)
	}
	if !strings.Contains(runErr.Error(), "boom-stderr-detail") {
		t.Fatalf("expected stderr in error, got %q", runErr.Error())
	}
}
