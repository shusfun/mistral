//go:build windows

package desktop

import (
	"os"
	"testing"
	"time"
)

func reapAndVerifyFixturePID(t *testing.T, pid int) {
	t.Helper()
	if pid <= 0 {
		return
	}
	if p, err := os.FindProcess(pid); err == nil {
		_ = p.Kill()
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if !processAlive(pid) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	if processAlive(pid) {
		t.Errorf("fixture pid %d still alive after cleanup", pid)
	}
}

func assertNoGuardFixtureChildren(t *testing.T, _ string) {
	t.Helper()
}

func fileInode(t *testing.T, _ string) uint64 {
	t.Helper()
	return 0
}
