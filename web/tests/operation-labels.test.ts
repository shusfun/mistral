import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatOperationKind,
  formatOperationProgress,
  formatOperationState,
  formatOperationStep,
  pickOperation,
} from "../src/operation-labels";
import type { OperationItem } from "../src/types";

function makeOp(overrides: Partial<OperationItem> = {}): OperationItem {
  return {
    id: "op-1",
    kind: "install",
    state: "running",
    progress: 0,
    total: 0,
    step: "downloading",
    trace_id: "trace-1",
    updated_at: "2026-12-24T01:00:00.000Z",
    ...overrides,
  };
}

test("operation-labels: 覆盖全部约定 kind / step / state，且未知 step 不露英文", () => {
  const kinds = [
    "install",
    "prepare",
    "import",
    "ocr_install",
    "update",
    "fallback_cpu",
    "start",
    "stop",
    "restart",
  ];
  for (const k of kinds) {
    const zh = formatOperationKind(k, "zh-CN");
    const en = formatOperationKind(k, "en");
    assert.ok(zh && zh !== k, `kind ${k} 应有中文名: ${zh}`);
    assert.ok(en, `kind ${k} 应有英文名`);
  }

  const steps = [
    "checking",
    "downloading",
    "verifying",
    "extracting",
    "importing",
    "queued",
    "preparing_model",
    "preparing_engine",
    "saving_deployment",
    "ready_to_restart",
    "ready",
  ];
  for (const s of steps) {
    const zh = formatOperationStep(s, "zh-CN");
    const en = formatOperationStep(s, "en");
    assert.ok(zh && zh !== s, `step ${s} 应有中文名: ${zh}`);
    assert.ok(en, `step ${s} 应有英文名`);
  }

  assert.equal(formatOperationStep("mystery_step_xyz", "zh-CN"), "处理中");
  assert.equal(formatOperationStep("", "zh-CN"), "处理中");
  assert.equal(formatOperationState("pending_restart", "zh-CN"), "待重启生效");
  assert.equal(formatOperationState("pending_restart", "en"), "Pending restart");
});

test("formatOperationProgress: 字节进度、文件数进度与未知总大小分支", () => {
  const byteOp = makeOp({
    kind: "update",
    step: "downloading",
    progress: 50 * 1024 * 1024,
    total: 100 * 1024 * 1024,
  });
  const b = formatOperationProgress(byteOp, "zh-CN");
  assert.equal(b.percent, 50);
  assert.equal(b.percentLabel, "50%");
  assert.equal(b.indeterminate, false);
  assert.equal(b.progressText.includes("%"), false);

  const fileOp = makeOp({
    kind: "import",
    step: "importing",
    progress: 2,
    total: 4,
  });
  const f = formatOperationProgress(fileOp, "zh-CN");
  assert.equal(f.isFileCount, true);
  assert.equal(f.percent, 50);
  assert.equal(f.percentLabel, "50%");
  assert.match(f.progressText, /2 \/ 4 个文件/);
  assert.equal(f.progressText.includes("%"), false);

  const unknownTotalOp = makeOp({
    kind: "ocr_install",
    step: "downloading",
    progress: 12 * 1024 * 1024,
    total: 0,
  });
  const u = formatOperationProgress(unknownTotalOp, "zh-CN");
  assert.equal(u.indeterminate, true);
  assert.equal(u.percent, null);
  assert.ok(u.progressText.length > 0);
});

test("pickOperation: 按 kind 与可选过滤条件选最新任务，同时刻优先 active 状态", () => {
  const ops: OperationItem[] = [
    makeOp({
      id: "old-ocr",
      kind: "ocr_install",
      source: "settings",
      state: "success",
      updated_at: "2026-12-24T01:00:00.000Z",
    }),
    makeOp({
      id: "new-ocr-translate",
      kind: "ocr_install",
      source: "translate",
      state: "running",
      updated_at: "2026-12-24T02:00:00.000Z",
    }),
    makeOp({
      id: "same-ts-done",
      kind: "update",
      state: "success",
      updated_at: "2026-12-24T03:00:00.000Z",
    }),
    makeOp({
      id: "same-ts-pending",
      kind: "update",
      state: "pending_restart",
      updated_at: "2026-12-24T03:00:00.000Z",
    }),
    makeOp({
      id: "asset-a",
      kind: "install",
      asset_id: "m-1",
      updated_at: "2026-12-24T04:00:00.000Z",
    }),
  ];

  assert.equal(
    pickOperation(ops, { kind: "ocr_install", source: "settings" })?.id,
    "old-ocr",
  );
  assert.equal(
    pickOperation(ops, { kind: "ocr_install" })?.id,
    "new-ocr-translate",
  );
  assert.equal(
    pickOperation(ops, { kind: "update" })?.id,
    "same-ts-pending",
  );
  assert.equal(
    pickOperation(ops, { kind: "install", assetId: "m-2" }),
    undefined,
  );
  assert.equal(
    pickOperation(ops, { kind: "install", assetId: "m-1" })?.id,
    "asset-a",
  );
});
