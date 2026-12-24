package desktop

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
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

func inspectProcessForTimeout(pid int) string {
	if pid <= 0 {
		return "(pid unknown)"
	}
	if runtime.GOOS == "windows" {
		return "(ps unavailable on windows)"
	}
	psCtx, psCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer psCancel()
	out, err := exec.CommandContext(psCtx, "/bin/ps", "-o", "pid,stat,wchan", "-p", strconv.Itoa(pid)).CombinedOutput()
	if err != nil {
		return fmt.Sprintf("ps err=%v out=%q", err, strings.TrimSpace(string(out)))
	}
	return strings.TrimSpace(string(out))
}

func TestRunCmdWithStderrPreservesExitCodeAndStderr(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const runTimeout = 5 * time.Second
	ctx, cancel := context.WithTimeout(context.Background(), runTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestExecDiagHelper$")
	cmd.Env = append(os.Environ(),
		"MISTRAL_EXEC_DIAG_HELPER=1",
		"MISTRAL_EXEC_DIAG_STDERR=boom-stderr-detail",
	)
	cmd.WaitDelay = 2 * time.Second

	var diagMu sync.Mutex
	var diagPID int
	var diagPS string
	cmd.Cancel = func() error {
		pid := 0
		if cmd.Process != nil {
			pid = cmd.Process.Pid
		}
		psOut := inspectProcessForTimeout(pid)
		diagMu.Lock()
		diagPID = pid
		diagPS = psOut
		diagMu.Unlock()
		if cmd.Process != nil {
			return cmd.Process.Kill()
		}
		return os.ErrProcessDone
	}

	done := make(chan error, 1)
	go func() {
		done <- runCmdWithStderr(cmd)
	}()

	var runErr error
	var waitTimedOut bool
	select {
	case runErr = <-done:
	case <-ctx.Done():
		select {
		case runErr = <-done:
		case <-time.After(3 * time.Second):
			waitTimedOut = true
		}
	}

	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		diagMu.Lock()
		pid, psOut := diagPID, diagPS
		diagMu.Unlock()
		if waitTimedOut {
			t.Fatalf("runCmdWithStderr timed out after %s (still waiting after kill): pid=%d ps=%q stderr=(unavailable while blocked in Wait)", runTimeout, pid, psOut)
		}
		t.Fatalf("runCmdWithStderr timed out after %s: pid=%d ps=%q err=%v", runTimeout, pid, psOut, runErr)
	}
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
