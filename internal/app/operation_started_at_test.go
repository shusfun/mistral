package app

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/safefs"
)

func TestOperationRecordsStartedAt(t *testing.T) {
	a := fixtureApp(t)
	before := time.Now().UTC().Add(-time.Second)
	release := make(chan struct{})
	op := a.operation("import", "", func(context.Context, string) error {
		<-release
		return nil
	})
	defer close(release)
	if op.StartedAt == nil {
		t.Fatal("new operation must carry started_at")
	}
	if op.StartedAt.Before(before) || op.StartedAt.After(time.Now().UTC().Add(time.Second)) {
		t.Fatalf("started_at out of range: %v", op.StartedAt)
	}
	raw, err := json.Marshal(op)
	if err != nil {
		t.Fatal(err)
	}
	var back map[string]any
	if err := json.Unmarshal(raw, &back); err != nil {
		t.Fatal(err)
	}
	if _, ok := back["started_at"]; !ok {
		t.Fatalf("started_at missing from JSON: %s", raw)
	}
}

// 旧版落盘的任务记录没有 started_at：反序列化后必须保持为空（界面显示「未知」），不能被填成零时间。
func TestOperationLegacyRecordHasNoStartedAt(t *testing.T) {
	var op Operation
	if err := json.Unmarshal([]byte(`{"id":"x","kind":"install","state":"success","progress":0,"total":0,"step":"","trace_id":"","updated_at":"2026-12-01T00:00:00Z"}`), &op); err != nil {
		t.Fatal(err)
	}
	if op.StartedAt != nil {
		t.Fatalf("legacy record started_at = %v, want nil", op.StartedAt)
	}
	raw, _ := json.Marshal(op)
	var back map[string]any
	_ = json.Unmarshal(raw, &back)
	if _, ok := back["started_at"]; ok {
		t.Fatalf("legacy record must not emit started_at: %s", raw)
	}
}

func TestCloseStopsPersistAndDoesNotDeadlockOnBlockedOperation(t *testing.T) {
	a := fixtureApp(t)
	entered := make(chan struct{})
	release := make(chan struct{})
	a.operation("import", "", func(context.Context, string) error {
		close(entered)
		<-release
		return nil
	})
	<-entered
	a.Close()
	defer close(release)

	// Delete persisted files after Close so any write-after-close is observable.
	_ = safefs.Remove(a.statePath)
	_ = safefs.Remove(a.secretsPath)
	if err := a.save(); err != nil {
		t.Fatalf("save after Close returned error: %v", err)
	}
	changed, err := a.persistConfigChange(func(cfg *Config) (bool, func(*Config), error) {
		cfg.Theme = "dark"
		return true, func(live *Config) { live.Theme = "dark" }, nil
	})
	if err != nil {
		t.Fatalf("persistConfigChange after Close returned error: %v", err)
	}
	if changed {
		t.Fatal("persistConfigChange after Close must report changed=false")
	}
	if _, err := os.Stat(a.statePath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("state.json was written after Close: err=%v", err)
	}
	if _, err := os.Stat(a.secretsPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("secrets.json was written after Close: err=%v", err)
	}
}
