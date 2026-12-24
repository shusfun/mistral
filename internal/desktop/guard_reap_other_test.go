//go:build !windows

package desktop

import (
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func reapAndVerifyFixturePID(t *testing.T, pid int) {
	t.Helper()
	if pid <= 0 {
		return
	}
	_ = syscall.Kill(pid, syscall.SIGKILL)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		var ws syscall.WaitStatus
		wpid, err := syscall.Wait4(pid, &ws, syscall.WNOHANG, nil)
		if wpid == pid || err == syscall.ECHILD {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	// If it wasn't our direct child or hasn't exited yet, confirm it is not alive.
	if syscall.Kill(pid, 0) == nil {
		t.Errorf("fixture pid %d still alive after cleanup", pid)
	}
}

func assertNoGuardFixtureChildren(t *testing.T, marker string) {
	t.Helper()
	out, err := exec.Command("/bin/ps", "-axo", "pid,ppid,stat,command").Output()
	if err != nil {
		t.Fatalf("ps failed while checking fixture children: %v", err)
	}
	self := strconv.Itoa(os.Getpid())
	var leaked []string
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		pid, ppid, stat := fields[0], fields[1], fields[2]
		if pid == self || strings.HasPrefix(stat, "Z") {
			continue
		}
		cmd := strings.Join(fields[3:], " ")
		if strings.Contains(cmd, "TestGuardFixture") && (ppid == self || (marker != "" && strings.Contains(cmd, marker))) {
			leaked = append(leaked, line)
		}
	}
	if len(leaked) > 0 {
		t.Fatalf("TestGuardFixture child processes leaked:\n%s", strings.Join(leaked, "\n"))
	}
}

func fileInode(t *testing.T, path string) uint64 {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat %q: %v", path, err)
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		t.Fatalf("unexpected Stat_t type %T for %q", info.Sys(), path)
	}
	return st.Ino
}
