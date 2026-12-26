package app

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestReproWaitForEngineRecordsBackendDecision(t *testing.T) {
	origDetector := deviceDetector
	deviceDetector = func(context.Context) Device {
		return Device{OS: "linux", Arch: "amd64", Cores: 4, Total: 8 << 30, Available: 4 << 30}
	}
	t.Cleanup(func() { deviceDetector = origDetector })

	a := fixtureApp(t)
	missingEngine := filepath.Join(a.dataDir, "missing-cpu-engine")
	a.mu.Lock()
	a.config.Backend = "auto"
	a.config.Engine = missingEngine
	a.installed[0].Path = missingEngine
	a.mu.Unlock()

	_ = a.waitForEngine(context.Background(), "00-11111111111111111111111111111111-2222222222222222-01")

	dec := a.getBackendDecision()
	if dec == nil {
		t.Fatal("waitForEngine did not record backendDecision (got nil)")
	}
	if strings.TrimSpace(dec.Reason) == "" {
		t.Fatalf("waitForEngine recorded backendDecision with empty Reason: %+v", dec)
	}
}

func TestReproEngineFailureCarriesCategory(t *testing.T) {
	a := fixtureApp(t)
	a.mu.Lock()
	a.recordEngineFailureLocked("engine_exited", "CUDA error: out of memory", 1, "", true)
	last := a.state.LastFailure
	a.mu.Unlock()

	if last == nil {
		t.Fatal("expected LastFailure to be set")
	}
	if last.Category != "out_of_memory" {
		t.Fatalf("LastFailure.Category = %q, want %q", last.Category, "out_of_memory")
	}
	if strings.TrimSpace(last.Summary) == "" {
		t.Fatalf("LastFailure.Summary is empty (failure=%+v)", last)
	}
}

func TestReproReadinessBadTargetNoPanic(t *testing.T) {
	a := fixtureApp(t)
	p := &engineProcess{
		done:       make(chan struct{}),
		ready:      make(chan struct{}),
		target:     "http://[::1",
		generation: "gen-repro",
	}
	go func() {
		time.Sleep(250 * time.Millisecond)
		close(p.done)
	}()

	finished := make(chan any, 1)
	go func() {
		defer func() {
			finished <- recover()
		}()
		a.readiness(p, "00-11111111111111111111111111111111-2222222222222222-01", time.Now())
	}()

	select {
	case rec := <-finished:
		if rec != nil {
			t.Fatalf("readiness panicked on invalid target: %v", rec)
		}
	case <-time.After(2 * time.Second):
		close(p.done)
		t.Fatal("readiness did not return within timeout after p.done closed")
	}

	select {
	case <-p.ready:
		t.Fatal("readiness unexpectedly marked invalid target as ready")
	default:
	}
}
