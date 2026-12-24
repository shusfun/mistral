package desktop

import (
	"bytes"
	"fmt"
	"os/exec"
	"strings"
)

const maxCapturedStderrBytes = 4 << 10

type boundedStderrBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (b *boundedStderrBuffer) Write(p []byte) (int, error) {
	origLen := len(p)
	if b.limit <= 0 {
		return origLen, nil
	}
	remaining := b.limit - b.buf.Len()
	if remaining <= 0 {
		b.truncated = true
		return origLen, nil
	}
	if len(p) > remaining {
		_, _ = b.buf.Write(p[:remaining])
		b.truncated = true
		return origLen, nil
	}
	_, _ = b.buf.Write(p)
	return origLen, nil
}

func (b *boundedStderrBuffer) String() string {
	s := strings.TrimSpace(b.buf.String())
	if b.truncated && s != "" {
		return s + "...(truncated)"
	}
	return s
}

func formatExecFailure(err error, stderr string) error {
	if err == nil {
		return nil
	}
	if stderr == "" {
		return err
	}
	return fmt.Errorf("%w (stderr: %s)", err, stderr)
}

// runCmdWithStderr runs cmd with a bounded stderr buffer so synchronous failures
// preserve both the underlying exit error/code and child stderr.
func runCmdWithStderr(cmd *exec.Cmd) error {
	stderr := &boundedStderrBuffer{limit: maxCapturedStderrBytes}
	if cmd.Stderr == nil {
		cmd.Stderr = stderr
	}
	err := cmd.Run()
	return formatExecFailure(err, stderr.String())
}
