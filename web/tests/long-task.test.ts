import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canRetryOperation,
  findConflictingRunningOp,
  formatConflictMessage,
  resolveTaskTriggerError,
  routeForOperation,
  sanitizeRouteId,
} from "../src/long-task";
import type { OperationItem } from "../src/types";

function op(overrides: Partial<OperationItem> = {}): OperationItem {
  return {
    id: "op-1",
    kind: "install",
    state: "running",
    progress: 0,
    total: 0,
    step: "downloading",
    trace_id: "t-1",
    updated_at: "2026-12-24T01:00:00.000Z",
    ...overrides,
  };
}

test("sanitizeRouteId: 白名单校验与非法回退", () => {
  assert.equal(sanitizeRouteId("translate"), "translate");
  assert.equal(sanitizeRouteId("#glossary"), "glossary");
  assert.equal(sanitizeRouteId("/local-models"), "local-models");
  assert.equal(sanitizeRouteId("settings"), null);
  assert.equal(sanitizeRouteId("updates"), null);
  assert.equal(sanitizeRouteId(""), null);
  assert.equal(sanitizeRouteId("unknown_page"), null);
  assert.equal(sanitizeRouteId("translate/../evil"), null);
  assert.equal(sanitizeRouteId("javascript:alert(1)"), null);
});

test("routeForOperation: 对齐各任务发起页", () => {
  assert.equal(routeForOperation({ kind: "install" }), "local-models");
  assert.equal(routeForOperation({ kind: "import" }), "local-models");
  assert.equal(routeForOperation({ kind: "prepare" }), "local-models");
  assert.equal(routeForOperation({ kind: "start" }), "local-models");
  assert.equal(routeForOperation({ kind: "stop" }), "local-models");
  assert.equal(routeForOperation({ kind: "restart" }), "local-models");
  assert.equal(routeForOperation({ kind: "ocr_install", source: "translate" }), "translate");
  assert.equal(routeForOperation({ kind: "ocr_install" }), "translate");
  assert.equal(routeForOperation({ kind: "glossary_curate" }), "glossary");
  assert.equal(routeForOperation({ kind: "fallback_cpu" }), "local-models");
});

test("canRetryOperation & findConflictingRunningOp: 仅禁用真正冲突的任务", () => {
  assert.equal(canRetryOperation({ kind: "ocr_install", state: "failed" }), true);
  assert.equal(canRetryOperation({ kind: "install", state: "running" }), false);
  assert.equal(canRetryOperation({ kind: "import", state: "failed" }), false);

  const runningPrepA = op({ id: "p-a", kind: "prepare", deployment_id: "dep-a", state: "running" });
  const runningInstall = op({ id: "inst-1", kind: "install", asset_kind: "model", state: "running" });

  assert.equal(
    findConflictingRunningOp(
      { id: "old-b", kind: "prepare", deployment_id: "dep-b" },
      [runningPrepA, runningInstall],
    ),
    undefined,
  );
  assert.equal(
    findConflictingRunningOp(
      { id: "old-a", kind: "prepare", deployment_id: "dep-a" },
      [runningPrepA],
    )?.id,
    "p-a",
  );
  assert.equal(
    findConflictingRunningOp({ id: "old-o", kind: "ocr_install" }, [runningInstall])?.id,
    "inst-1",
  );
});

test("formatConflictMessage & resolveTaskTriggerError: 409 冲突转人话", () => {
  assert.equal(formatConflictMessage("ocr_install", "zh-CN"), "正在安装 OCR 引擎，完成后再试。");
  assert.match(formatConflictMessage("install", "en"), /Install/);
  assert.equal(formatConflictMessage(undefined, "zh-CN"), "另一项安装或更新任务正在进行，请完成后再试。");

  const resolved = resolveTaskTriggerError(
    { message: "installation_in_progress", conflictKind: "ocr_install", conflictId: "op-9" },
    "zh-CN",
  );
  assert.equal(resolved.message, "正在安装 OCR 引擎，完成后再试。");
  assert.equal(resolved.cancelled, false);
});
