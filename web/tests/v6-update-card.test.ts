import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canRetryOperation,
  isRetryableUpdateError,
  selectUpdateCard,
} from "../src/long-task";
import { formatOperationCompletedText } from "../src/operation-labels";
import {
  formatVersionLabel,
  shouldReloadForServerIdentity,
} from "../src/update-check";
import type { OperationItem } from "../src/types";

function makeOp(overrides: Partial<OperationItem> = {}): OperationItem {
  return {
    id: "op-1",
    kind: "update",
    state: "failed",
    progress: 0,
    total: 0,
    step: "checking",
    error: "update_download_failed",
    trace_id: "t-1",
    updated_at: "2026-12-24T04:00:00.000Z",
    ...overrides,
  };
}

test("isRetryableUpdateError 与 canRetryOperation 识别不可重试更新错误", () => {
  for (const code of [
    "already_current",
    "update_requires_installer",
    "update_repository_unconfigured",
    "desktop_action_required",
    "update_asset_missing",
    "updater_unavailable",
    "update_in_progress",
  ]) {
    assert.equal(isRetryableUpdateError(code), false, `${code} 应不可重试`);
    assert.equal(
      canRetryOperation(makeOp({ error: code })),
      false,
      `update(${code}) 不应显示重试`,
    );
  }
  assert.equal(isRetryableUpdateError("update_download_failed"), true);
  assert.equal(isRetryableUpdateError("update_sources_failed"), true);
  assert.equal(canRetryOperation(makeOp({ error: "update_download_failed" })), true);
  assert.equal(
    canRetryOperation(makeOp({ state: "success", step: "already_current", error: "" })),
    false,
  );
});

test("selectUpdateCard 覆盖各状态分支", () => {
  const opTime = Date.parse("2026-12-24T04:00:00.000Z");

  // 1. already_current 任务显示已是最新版本
  const curCard = selectUpdateCard({
    op: makeOp({ state: "success", step: "already_current", error: "", asset_id: "0.2.4" }),
    currentVersion: "0.2.4",
  });
  assert.equal(curCard.kind, "already_current");
  assert.equal(curCard.version, "v0.2.4");

  // 2. 更新的检查结果显示已是最新时，收起旧的失败/取消/中断卡片
  for (const state of ["failed", "cancelled", "interrupted"] as const) {
    const collapsed = selectUpdateCard({
      op: makeOp({ state }),
      check: { available: false, version: "0.2.4", checkedAt: opTime + 1000 },
      currentVersion: "0.2.4",
    });
    assert.equal(collapsed.kind, "already_current", `${state} 应被较新的已是最新检查结果收起`);
    assert.equal(collapsed.version, "v0.2.4");
  }

  // 3. 更新的检查结果发现新版本时，收起旧失败卡片并显示新版本
  const availCard = selectUpdateCard({
    op: makeOp({ state: "failed", error: "update_download_failed" }),
    check: { available: true, version: "0.2.5", checkedAt: opTime + 1000 },
    currentVersion: "0.2.4",
  });
  assert.equal(availCard.kind, "available");
  assert.equal(availCard.version, "v0.2.5");

  // 4. 不可重试错误 update_requires_installer 给出 download_installer 下一步
  const installerCard = selectUpdateCard({
    op: makeOp({ state: "failed", error: "update_requires_installer" }),
    currentVersion: "0.2.4",
  });
  assert.equal(installerCard.kind, "failed");
  assert.equal(installerCard.retryable, false);
  assert.equal(installerCard.nextAction, "download_installer");

  // 5. 不可重试错误 update_asset_missing 不给重试，给 check
  const missingAssetCard = selectUpdateCard({
    op: makeOp({ state: "failed", error: "update_asset_missing" }),
    currentVersion: "0.2.4",
  });
  assert.equal(missingAssetCard.kind, "failed");
  assert.equal(missingAssetCard.retryable, false);
  assert.equal(missingAssetCard.nextAction, "check");

  // 6. 可重试失败且无更新检查结果时给出 retry
  const retryCard = selectUpdateCard({
    op: makeOp({ state: "failed", error: "update_download_failed" }),
    check: { available: false, version: "0.2.4", checkedAt: opTime - 1000 },
    currentVersion: "0.2.4",
  });
  assert.equal(retryCard.kind, "failed");
  assert.equal(retryCard.retryable, true);
  assert.equal(retryCard.nextAction, "retry");

  // 7. running / pending_restart 优先
  const runningCard = selectUpdateCard({
    op: makeOp({ state: "running" }),
    check: { available: false, version: "0.2.4", checkedAt: opTime + 1000 },
    currentVersion: "0.2.4",
  });
  assert.equal(runningCard.kind, "running");

  const pendingCard = selectUpdateCard({
    op: makeOp({ state: "pending_restart", asset_id: "0.2.5" }),
    check: { available: false, version: "0.2.4", checkedAt: opTime + 1000 },
    currentVersion: "0.2.4",
  });
  assert.equal(pendingCard.kind, "pending_restart");
  assert.equal(pendingCard.version, "v0.2.5");
});

test("shouldReloadForServerIdentity 仅在 instance 或 version 变化时返回 true", () => {
  assert.equal(
    shouldReloadForServerIdentity(null, { instance: "a", version: "0.2.4" }),
    false,
  );
  assert.equal(
    shouldReloadForServerIdentity(
      { instance: "a", version: "0.2.4" },
      { instance: "a", version: "v0.2.4" },
    ),
    false,
  );
  assert.equal(
    shouldReloadForServerIdentity(
      { instance: "a", version: "0.2.4" },
      { instance: "b", version: "0.2.4" },
    ),
    true,
  );
  assert.equal(
    shouldReloadForServerIdentity(
      { instance: "a", version: "0.2.3" },
      { instance: "a", version: "v0.2.4" },
    ),
    true,
  );
  assert.equal(
    shouldReloadForServerIdentity(
      { instance: "a", version: "0.2.4" },
      { instance: "", version: "" },
    ),
    false,
  );
});

test("formatVersionLabel 统一 v 前缀", () => {
  assert.equal(formatVersionLabel("0.2.4"), "v0.2.4");
  assert.equal(formatVersionLabel("v0.2.4"), "v0.2.4");
  assert.equal(formatVersionLabel("  V0.2.4 "), "v0.2.4");
  assert.equal(formatVersionLabel(""), "");
});

test("formatOperationCompletedText 在中文 ASCII 结尾时补空格", () => {
  assert.equal(formatOperationCompletedText("更新 mistral", "zh-CN"), "更新 mistral 已完成。");
  assert.equal(formatOperationCompletedText("下载与安装", "zh-CN"), "下载与安装已完成。");
  assert.equal(formatOperationCompletedText("Update mistral", "en"), "Update mistral completed.");
});
