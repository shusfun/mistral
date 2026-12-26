package app

import (
	"context"
	"encoding/json"
	"testing"
)

func TestOperationRecordsBackend(t *testing.T) {
	t.Run("prepare_records_resolved_backend", func(t *testing.T) {
		resetDeviceCache()
		defer func() {
			deviceProbeFn = detectDeviceUncached
			resetDeviceCache()
		}()
		deviceProbeFn = func(_ context.Context) Device {
			return Device{CUDA: false}
		}

		a := prepareFixture(t)
		op := submitPrepare(t, a, `{"id":"op-backend-auto","model":"fixture.gguf","backend":"auto","auto_start":false,"idle_minutes":10,"tuning":{"context":2048,"sequences":1}}`)
		finished := waitPrepare(t, a, op.ID)
		if finished.State != "success" {
			t.Fatalf("prepare failed: %+v", finished)
		}
		if finished.Backend == "" || finished.Backend == "auto" {
			t.Fatalf("expected resolved non-auto backend on operation, got %q (op=%+v)", finished.Backend, finished)
		}
		if finished.Backend != "cpu" {
			t.Fatalf("expected backend cpu without CUDA, got %q", finished.Backend)
		}
	})

	t.Run("prepare_explicit_backend_recorded", func(t *testing.T) {
		a := prepareFixture(t)
		op := submitPrepare(t, a, `{"id":"op-backend-cpu","model":"fixture.gguf","backend":"cpu","auto_start":false,"idle_minutes":10,"tuning":{"context":2048,"sequences":1}}`)
		finished := waitPrepare(t, a, op.ID)
		if finished.State != "success" {
			t.Fatalf("prepare failed: %+v", finished)
		}
		if finished.Backend != "cpu" {
			t.Fatalf("finished.Backend = %q, want cpu", finished.Backend)
		}
	})

	t.Run("legacy_operation_json_without_backend_decodes_cleanly", func(t *testing.T) {
		raw := `{"id":"legacy-1","kind":"install","state":"success","progress":100,"total":100,"step":"done","trace_id":"t1","updated_at":"2026-01-01T00:00:00Z"}`
		var op Operation
		if err := json.Unmarshal([]byte(raw), &op); err != nil {
			t.Fatalf("unmarshal legacy operation failed: %v", err)
		}
		if op.Backend != "" {
			t.Fatalf("legacy op.Backend = %q, want empty", op.Backend)
		}
		encoded, err := json.Marshal(op)
		if err != nil {
			t.Fatal(err)
		}
		var m map[string]any
		if err := json.Unmarshal(encoded, &m); err != nil {
			t.Fatal(err)
		}
		if _, exists := m["backend"]; exists {
			t.Fatalf("expected empty backend to be omitted, got %s", string(encoded))
		}
	})
}
