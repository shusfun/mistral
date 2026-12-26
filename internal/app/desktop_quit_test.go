package app

import (
	"net"
	"testing"
	"time"
)

func TestQuitExistingReturnsErrorWhenNotRunning(t *testing.T) {
	dir := t.TempDir()
	if err := QuitExisting("127.0.0.1:1", dir, false, 500*time.Millisecond); err == nil {
		t.Fatal("expected QuitExisting error when no instance is running")
	}
}

func TestQuitExistingWaitsForLockRelease(t *testing.T) {
	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		a.Close()
		t.Fatalf("listen: %v", err)
	}
	addr := ln.Addr().String()
	done := make(chan error, 1)
	go func() {
		done <- a.ServeListener(ln)
	}()

	// Wait until ServeListener acquires instance.lock and writes instance.json.
	deadline := time.Now().Add(2 * time.Second)
	for {
		if _, err := readInstanceRecord(dir); err == nil {
			break
		}
		if time.Now().After(deadline) {
			a.Close()
			t.Fatal("timed out waiting for instance.json")
		}
		time.Sleep(15 * time.Millisecond)
	}

	if err := QuitExisting(addr, dir, false, 5*time.Second); err != nil {
		t.Fatalf("QuitExisting failed: %v", err)
	}
	// After QuitExisting returns, the data dir lock must already be free.
	lock, err := AcquireDataDirLock(dir)
	if err != nil {
		t.Fatalf("data dir lock still held after QuitExisting returned: %v", err)
	}
	lock.Release()
	<-done
}
