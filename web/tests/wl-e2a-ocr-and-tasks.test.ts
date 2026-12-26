import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { checkFaultActions, resolveOcrEmptyActions } from "../src/fault-actions";
import { formatOcrFailureMessage } from "../src/operation-labels";
import {
  buildTaskRowFaultView,
  formatTaskSubtitle,
  shouldShowTaskBackend,
} from "../src/pages/tasks/tasks-view";
import type { OperationItem } from "../src/types";

function makeOp(overrides: Partial<OperationItem> = {}): OperationItem {
  return {
    id: "op-e2a",
    kind: "install",
    state: "failed",
    progress: 0,
    total: 0,
    step: "",
    trace_id: "trace-e2a",
    updated_at: "2026-12-27T00:00:00.000Z",
    ...overrides,
  };
}

test("WL-E2A: OCR 失败空态按 requiredFaultActions 决定按钮", () => {
  const nonRetryZh = formatOcrFailureMessage("supplement_repository_required", "zh-CN");
  const nonRetryActions = resolveOcrEmptyActions(nonRetryZh, false);
  const nonRetryKinds = nonRetryActions.map((a) => a.kind);
  assert.deepEqual(checkFaultActions(nonRetryZh, nonRetryKinds), []);
  assert.equal(nonRetryKinds.includes("retry"), false, `不可重试时不该显示重试按钮：${JSON.stringify(nonRetryActions)}`);
  const settingsBtn = nonRetryActions.find((a) => a.kind === "open-settings-advanced");
  assert.ok(settingsBtn, "应提供去设置 → 高级按钮");
  assert.equal(settingsBtn.route, "settings");
  assert.equal(settingsBtn.subPath, "advanced");
  const logsBtn = nonRetryActions.find((a) => a.kind === "open-logs");
  assert.ok(logsBtn, "应提供查看运行日志按钮");
  assert.equal(logsBtn.route, "tasks");
  assert.equal(logsBtn.subPath, "logs/ocr");

  const retryZh = formatOcrFailureMessage("engine_exited", "zh-CN");
  const retryActions = resolveOcrEmptyActions(retryZh, false);
  const retryKinds = retryActions.map((a) => a.kind);
  assert.deepEqual(checkFaultActions(retryZh, retryKinds), []);
  assert.equal(retryKinds.includes("retry"), true);
  assert.equal(retryKinds.includes("open-logs"), true);
  assert.equal(retryKinds.includes("open-settings-advanced"), true);

  const nonRetryEn = formatOcrFailureMessage("supplement_repository_required", "en");
  const nonRetryEnKinds = resolveOcrEmptyActions(nonRetryEn, true).map((a) => a.kind);
  assert.deepEqual(checkFaultActions(nonRetryEn, nonRetryEnKinds), []);
  assert.equal(nonRetryEnKinds.includes("retry"), false);
  assert.equal(nonRetryEnKinds.includes("open-settings-advanced"), true);
  assert.equal(nonRetryEnKinds.includes("open-logs"), true);

  // 兜底：无关键词的未知错误仍保留重试，避免空态无任何按钮
  const fallbackKinds = resolveOcrEmptyActions("未知错误", false).map((a) => a.kind);
  assert.deepEqual(fallbackKinds, ["retry"]);

  const src = readFileSync(
    resolve(import.meta.dirname, "../src/pages/translate/ImageOcrEmptyState.tsx"),
    "utf8",
  );
  assert.match(src, /resolveOcrEmptyActions/);
  assert.doesNotMatch(src, /onRetry=\{ocrOp\.state !== "running" \? onInstallOcr : undefined\}/);
});

test("WL-E2A: 任务行失败 fixture 的说明与按钮通过 checkFaultActions 校验", () => {
  const fixtures: Array<{ name: string; op: OperationItem; lang: "zh-CN" | "en" }> = [
    {
      name: "启动实例失败（可重试）",
      op: makeOp({
        id: "op-start-1",
        kind: "start",
        deployment_id: "default",
        error: "operation_failed",
      }),
      lang: "zh-CN",
    },
    {
      name: "启动实例引擎异常退出（含日志提示）",
      op: makeOp({
        id: "op-start-exit",
        kind: "start",
        deployment_id: "default",
        error: "engine_exited",
      }),
      lang: "zh-CN",
    },
    {
      name: "运行时安装下载失败（重试不会成功）",
      op: makeOp({
        id: "op-engine-noretry",
        kind: "install",
        asset_kind: "engine",
        asset_id: "mistralrs-cuda",
        error: "supplement_repository_required",
      }),
      lang: "zh-CN",
    },
    {
      name: "运行时安装失败（可重试网络错误）",
      op: makeOp({
        id: "op-engine-net",
        kind: "install",
        asset_kind: "engine",
        asset_id: "mistralrs-cuda",
        error: "network_error",
      }),
      lang: "zh-CN",
    },
    {
      name: "OCR 安装失败（重试不会成功）",
      op: makeOp({
        id: "op-ocr-noretry",
        kind: "ocr_install",
        error: "supplement_repository_required",
      }),
      lang: "zh-CN",
    },
    {
      name: "OCR 安装失败（引擎异常退出可重试）",
      op: makeOp({
        id: "op-ocr-exit",
        kind: "ocr_install",
        error: "engine_exited",
      }),
      lang: "zh-CN",
    },
    {
      name: "准备部署失败（缺少 prepare 参数不可重试）",
      op: makeOp({
        id: "op-prep-noparam",
        kind: "prepare",
        error: "operation_failed",
      }),
      lang: "zh-CN",
    },
    {
      name: "导入模型失败（不可重试但原报错说请重试）",
      op: makeOp({
        id: "op-import-fail",
        kind: "import",
        error: "operation_failed",
      }),
      lang: "zh-CN",
    },
    {
      name: "OCR 安装失败 EN（无包）",
      op: makeOp({
        id: "op-ocr-en-noretry",
        kind: "ocr_install",
        error: "supplement_repository_required",
      }),
      lang: "en",
    },
    {
      name: "OCR 安装失败 EN（可重试）",
      op: makeOp({
        id: "op-ocr-en-exit",
        kind: "ocr_install",
        error: "engine_exited",
      }),
      lang: "en",
    },
  ];

  for (const fx of fixtures) {
    const view = buildTaskRowFaultView(fx.op, fx.lang === "en" ? "Failed" : "失败", fx.lang);
    const kinds = view.actions
      .map((a) => a.faultKind)
      .filter((k): k is NonNullable<typeof k> => Boolean(k));
    const violations = checkFaultActions(view.summary, kinds);
    assert.deepEqual(
      violations,
      [],
      `${fx.name} 文案与按钮不一致：summary="${view.summary}", actions=${JSON.stringify(kinds)}, violations=${JSON.stringify(violations)}`,
    );

    if (fx.op.kind === "start" && fx.op.error === "operation_failed") {
      assert.equal(view.retryable, true, "可重试的启动实例失败应提供重试");
      assert.equal(kinds.includes("retry"), true);
    }
    if (fx.op.kind === "ocr_install" && fx.op.error === "supplement_repository_required") {
      assert.equal(view.retryable, false);
      assert.equal(kinds.includes("retry"), false);
      assert.equal(kinds.includes("open-settings-advanced"), true);
      assert.equal(kinds.includes("open-logs"), true);
      const logAction = view.actions.find((a) => a.faultKind === "open-logs");
      assert.equal(logAction?.route, "tasks");
      assert.ok(logAction?.subPath?.startsWith("logs/"));
    }
    if (!view.retryable && fx.lang === "zh-CN") {
      assert.equal(
        view.summary.includes("请重试"),
        false,
        `${fx.name} 不可重试时说明不应写「请重试」：${view.summary}`,
      );
    }
  }
});

test("WL-E2A 条目 10: 后端缺失时整段省略且不出现「后端：未知」或「。 ·」", () => {
  const opNoBackend = makeOp({
    kind: "prepare",
    backend: undefined,
    error: "operation_failed",
  });
  assert.equal(shouldShowTaskBackend(opNoBackend), false);
  const subNoBackend = formatTaskSubtitle(opNoBackend, "失败", "zh-CN");
  assert.equal(subNoBackend.includes("后端：未知"), false, subNoBackend);
  assert.equal(subNoBackend.includes("。 ·"), false, subNoBackend);

  const opWithBackend = makeOp({
    kind: "prepare",
    backend: "cuda",
    error: "operation_failed",
  });
  assert.equal(shouldShowTaskBackend(opWithBackend), true);
  const subWithBackend = formatTaskSubtitle(opWithBackend, "失败", "zh-CN");
  assert.equal(subWithBackend.includes("后端：CUDA"), true, subWithBackend);
  assert.equal(subWithBackend.includes("。 ·"), false, subWithBackend);
  assert.equal(subWithBackend.includes("后端：未知"), false, subWithBackend);

  const opEmptyBackend = makeOp({
    kind: "start",
    backend: "   ",
    error: "operation_failed",
  });
  assert.equal(shouldShowTaskBackend(opEmptyBackend), false);
  const subEmptyBackend = formatTaskSubtitle(opEmptyBackend, "失败", "zh-CN");
  assert.equal(subEmptyBackend.includes("后端："), false, subEmptyBackend);
});
