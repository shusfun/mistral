import assert from "node:assert/strict";
import { test } from "node:test";
import { canRetryOperation } from "../src/long-task";
import { runtimeFailureView } from "../src/pages/local-models/device-view";
import { instanceStatusView } from "../src/pages/local-models/instances-view";
import type { DeploymentView, OperationItem, StatusResponse } from "../src/types";

const op = (o: Partial<OperationItem>) =>
  ({ id: "x", kind: "install", state: "failed", progress: 0, total: 0, step: "", trace_id: "", updated_at: "", ...o }) as OperationItem;

// 截图 round3 tasks-tasks__error：报错写「重试不会成功」，旁边的「重试」却能点。
test("WD-R5: 资产缺失这类不可重试错误，任务不提供重试", () => {
  assert.equal(canRetryOperation(op({ asset_kind: "engine", error: "supplement_repository_required" })), false);
  assert.equal(canRetryOperation(op({ kind: "ocr_install", error: "supplement_repository_required" })), false);
  assert.equal(canRetryOperation(op({ asset_kind: "engine", error: "network_error" })), true);
});

// 截图 round3 local-models-runtime__error：已是 CPU 版、资产缺失时，故障条不能再给「重试」。
test("WD-R5: 运行时已是 CPU 且不可重试时，故障条不给重试动作", () => {
  const v = runtimeFailureView(
    op({ asset_kind: "engine", asset_id: "mistralrs-cpu", error: "supplement_repository_required" }),
    { backend: "cpu", engine: "x", engine_version: "" } as StatusResponse["settings"],
    "zh-CN",
  );
  assert.equal(v?.canFallbackCpu, false);
  assert.equal(v?.retryable, false);
});

// 截图 round3 local-models-instances__error：CPU 实例异常退出还建议「改用 CPU」。
test("WD-R5: CPU 实例异常退出不再建议改用 CPU", () => {
  const dep = { id: "default", default: true, model: "fixture.gguf", backend: "cpu", status: { state: "failed", backend: "cpu", error: "engine_exited" } } as unknown as DeploymentView;
  const view = instanceStatusView(dep, { locale: "zh-CN", runtimeReady: true, hasEngine: true });
  assert.equal(view.detail.includes("改用 CPU"), false, view.detail);
});
