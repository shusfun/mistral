import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OPERATION_KIND_LABELS,
  OPERATION_STATE_LABELS,
  OPERATION_STEP_LABELS,
  formatOperationProgress,
  formatOperationStatusLabel,
  getOperationActionLabels,
  isIndeterminate,
  operationStatusState,
} from "../src/operation-labels";
import type { OperationItem } from "../src/types";

function makeOp(overrides: Partial<OperationItem> = {}): OperationItem {
  return {
    id: "op-we1",
    kind: "install",
    state: "running",
    progress: 0,
    total: 0,
    step: "downloading",
    trace_id: "trace-we1",
    updated_at: "2026-12-26T15:00:00.000Z",
    ...overrides,
  };
}

test("we1: operationStatusState 覆盖 7 种输入且区分排队、待重启与已中断", () => {
  const queued = makeOp({ state: "running", step: "queued", progress: 0, total: 0 });
  const running = makeOp({ state: "running", step: "downloading", progress: 20, total: 100 });
  const pendingRestart = makeOp({ state: "pending_restart", step: "ready_to_restart" });
  const success = makeOp({ state: "success", step: "ready" });
  const failed = makeOp({ state: "failed", step: "downloading", error: "network_error" });
  const cancelled = makeOp({ state: "cancelled", step: "preparing_model" });
  const interrupted = makeOp({ state: "interrupted", step: "downloading" });

  assert.equal(operationStatusState(queued), "queued");
  assert.equal(operationStatusState(running), "active");
  assert.equal(operationStatusState(pendingRestart), "active");
  assert.equal(operationStatusState(success), "ok");
  assert.equal(operationStatusState(failed), "fault");
  assert.equal(operationStatusState(cancelled), "off");
  assert.equal(operationStatusState(interrupted), "attention");

  // 待重启生效（info 蓝）与已中断（琥珀）必须在 StatusState 上明确区分
  assert.notEqual(
    operationStatusState(pendingRestart),
    operationStatusState(interrupted),
  );
  // 排队与普通进行中必须区分
  assert.notEqual(operationStatusState(queued), operationStatusState(running));

  // 状态文案核对
  assert.equal(formatOperationStatusLabel(queued, "zh-CN"), "排队中");
  assert.equal(formatOperationStatusLabel(queued, "en"), "Queued");
  assert.equal(formatOperationStatusLabel(running, "zh-CN"), "进行中");
  assert.equal(formatOperationStatusLabel(running, "en"), "Running");
  assert.equal(formatOperationStatusLabel(cancelled, "zh-CN"), "已取消");
  assert.equal(formatOperationStatusLabel(cancelled, "en"), "Cancelled");
  assert.equal(formatOperationStatusLabel(pendingRestart, "zh-CN"), "待重启生效");
  assert.equal(formatOperationStatusLabel(interrupted, "zh-CN"), "已中断");
  assert.notEqual(
    formatOperationStatusLabel(pendingRestart, "zh-CN"),
    formatOperationStatusLabel(interrupted, "zh-CN"),
  );
});

test("we1: 默认按钮文案统一为取消/重试/立即重启，且不包含旧动词", () => {
  const zh = getOperationActionLabels("zh-CN");
  const en = getOperationActionLabels("en");

  assert.equal(zh.cancel, "取消");
  assert.equal(zh.retry, "重试");
  assert.equal(zh.restart, "立即重启");

  assert.equal(en.cancel, "Cancel");
  assert.equal(en.retry, "Retry");
  assert.equal(en.restart, "Restart now");

  const forbidden = ["撤销", "中止", "再试一次"];
  const allTexts: string[] = [zh.cancel, zh.retry, zh.restart, en.cancel, en.retry, en.restart];
  for (const dict of [OPERATION_KIND_LABELS, OPERATION_STEP_LABELS, OPERATION_STATE_LABELS]) {
    for (const pair of Object.values(dict)) {
      allTexts.push(pair.zh, pair.en);
    }
  }
  for (const text of allTexts) {
    for (const bad of forbidden) {
      assert.equal(
        text.includes(bad),
        false,
        `文案 "${text}" 不应包含旧动词 "${bad}"`,
      );
    }
  }
});

test("we1: isIndeterminate 正确识别 total=0、排队与确定进度", () => {
  const totalZero = makeOp({ state: "running", step: "extracting", progress: 12, total: 0 });
  const totalZeroEmpty = makeOp({ state: "running", step: "checking", progress: 0, total: 0 });
  const queuedWithTotal = makeOp({ state: "running", step: "queued", progress: 40, total: 100 });
  const queuedEmpty = makeOp({ state: "running", step: "queued", progress: 0, total: 0 });
  const determinate = makeOp({ state: "running", step: "downloading", progress: 40, total: 100 });
  const determinateZeroProgress = makeOp({
    state: "running",
    step: "downloading",
    progress: 0,
    total: 100,
  });
  const cancelledZero = makeOp({ state: "cancelled", step: "preparing_model", progress: 0, total: 0 });
  const successZero = makeOp({ state: "success", step: "ready", progress: 0, total: 0 });

  assert.equal(isIndeterminate(totalZero), true);
  assert.equal(isIndeterminate(totalZeroEmpty), true);
  assert.equal(isIndeterminate(queuedWithTotal), true);
  assert.equal(isIndeterminate(queuedEmpty), true);
  assert.equal(isIndeterminate(determinate), false);
  assert.equal(isIndeterminate(determinateZeroProgress), false);
  assert.equal(isIndeterminate(cancelledZero), false);
  assert.equal(isIndeterminate(successZero), false);

  const queuedProgress = formatOperationProgress(queuedWithTotal, "zh-CN");
  assert.equal(queuedProgress.indeterminate, true);
  assert.equal(queuedProgress.percent, null);
});
