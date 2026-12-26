package app

import (
	"encoding/json"
	"testing"
)

// 复现：显式 cuda 安装引擎但找不到安装包时，失败任务不能丢后端（界面会显示「后端：未知」）。
func TestOperationBackendRecordedOnFailedEngineInstall(t *testing.T) {
	a := prepareFixture(t)
	w := request(t, a, "POST", "/api/v1/assets/install", `{"kind":"engine","id":"engine-cuda","backend":"cuda"}`, true)
	if w.Code != 202 {
		t.Fatalf("install: %d %s", w.Code, w.Body.String())
	}
	var op Operation
	if err := json.Unmarshal(w.Body.Bytes(), &op); err != nil {
		t.Fatal(err)
	}
	finished := waitPrepare(t, a, op.ID)
	if finished.State != "failed" {
		t.Skipf("fixture catalog unexpectedly has a cuda engine (state=%s); repro needs a missing asset", finished.State)
	}
	if finished.Backend != "cuda" {
		t.Fatalf("failed engine install backend = %q, want cuda (err=%s)", finished.Backend, finished.Error)
	}
}
