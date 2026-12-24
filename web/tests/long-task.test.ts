import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canRetryOperation,
  extractLatestInstallOp,
  findConflictingRunningOp,
  formatBackendResolution,
  formatConflictMessage,
  getDeploymentDisplayName,
  normalizeOperationForDisplay,
  pickDeploymentFallbackOp,
  pickDeploymentPrepareOp,
  resolveExchangeHash,
  resolveTaskTriggerError,
  routeForOperation,
  sanitizeRouteId,
} from "../src/long-task";
import { parseUpdateCheck } from "../src/update-check";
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

test("resolveExchangeHash & sanitizeRouteId: 白名单校验与非法回退", () => {
  assert.equal(sanitizeRouteId("updates"), "updates");
  assert.equal(sanitizeRouteId("#channels"), "channels");
  assert.equal(sanitizeRouteId("/models"), "models");
  assert.equal(sanitizeRouteId(""), null);
  assert.equal(sanitizeRouteId("unknown_page"), null);
  assert.equal(sanitizeRouteId("updates/../evil"), null);
  assert.equal(sanitizeRouteId("javascript:alert(1)"), null);

  assert.deepEqual(resolveExchangeHash(""), null);
  assert.deepEqual(resolveExchangeHash("#overview"), null);
  assert.deepEqual(resolveExchangeHash("#exchange="), null);
  assert.deepEqual(resolveExchangeHash("#exchange=abc123&route=updates"), {
    code: "abc123",
    nextHash: "#updates",
  });
  assert.deepEqual(resolveExchangeHash("#exchange=abc123&route=channels"), {
    code: "abc123",
    nextHash: "#channels",
  });
  assert.deepEqual(resolveExchangeHash("#exchange=abc123&route=bad_route"), {
    code: "abc123",
    nextHash: "#overview",
  });
  assert.deepEqual(resolveExchangeHash("#exchange=abc123&ui=fast-1"), {
    code: "abc123",
    nextHash: "#instances/fast-1",
  });
  assert.deepEqual(resolveExchangeHash("#exchange=abc123"), {
    code: "abc123",
    nextHash: "#overview",
  });
});

test("parseUpdateCheck: 读取顶层与 manifest.notes", () => {
  const fromTop = parseUpdateCheck({
    current: "0.2.3",
    available: true,
    notes: "修复了若干体验问题",
    manifest: { version: "0.2.4" },
  });
  assert.equal(fromTop.available, true);
  assert.equal(fromTop.notes, "修复了若干体验问题");
  assert.equal(fromTop.manifest?.notes, "修复了若干体验问题");

  const fromManifest = parseUpdateCheck({
    current: "0.2.3",
    available: true,
    notes: "旧摘要",
    manifest: { version: "0.2.4", notes: "完整发布说明" },
  });
  assert.equal(fromManifest.notes, "完整发布说明");
  assert.equal(fromManifest.manifest?.notes, "完整发布说明");

  const latest = parseUpdateCheck({ current: "0.2.4", available: false });
  assert.equal(latest.available, false);
  assert.equal(latest.notes, undefined);
});

test("normalizeOperationForDisplay: 将后端分离的 error + detail 合并以展示折叠技术详情", () => {
  const failedWithDetail = op({
    state: "failed",
    error: "update_download_failed",
    detail: "GET https://example.com/release.zip: timeout",
  });
  const norm = normalizeOperationForDisplay(failedWithDetail);
  assert.equal(
    norm.error,
    "update_download_failed: GET https://example.com/release.zip: timeout",
  );
  // 原对象不被修改
  assert.equal(failedWithDetail.error, "update_download_failed");

  const alreadyCombined = op({
    state: "failed",
    error: "update_download_failed: raw",
    detail: "ignored",
  });
  assert.equal(normalizeOperationForDisplay(alreadyCombined), alreadyCombined);

  const running = op({
    state: "running",
    detail: "HY-MT1.5-1.8B-Q4_K_M.gguf",
  });
  assert.equal(normalizeOperationForDisplay(running), running);

  const emptyErrorWithDetail = op({
    state: "interrupted",
    error: "",
    detail: "process killed",
  });
  assert.equal(
    normalizeOperationForDisplay(emptyErrorWithDetail).error,
    "operation_failed: process killed",
  );
});

test("routeForOperation: 按 B2 D2 对齐各任务发起页", () => {
  assert.equal(routeForOperation({ kind: "update" }), "updates");
  assert.equal(routeForOperation({ kind: "install" }), "models");
  assert.equal(routeForOperation({ kind: "import" }), "models");
  assert.equal(routeForOperation({ kind: "prepare" }), "instances");
  assert.equal(routeForOperation({ kind: "start" }), "instances");
  assert.equal(routeForOperation({ kind: "stop" }), "instances");
  assert.equal(routeForOperation({ kind: "restart" }), "instances");
  assert.equal(routeForOperation({ kind: "ocr_install", source: "translate" }), "translate");
  assert.equal(routeForOperation({ kind: "ocr_install", source: "settings" }), "updates");
  assert.equal(routeForOperation({ kind: "ocr_install" }), "updates");
  assert.equal(routeForOperation({ kind: "fallback_cpu" }), "overview");
});

test("canRetryOperation & findConflictingRunningOp: 支持 update 且仅禁用真正冲突的任务", () => {
  assert.equal(canRetryOperation({ kind: "update", state: "failed" }), true);
  assert.equal(canRetryOperation({ kind: "update", state: "interrupted" }), true);
  assert.equal(canRetryOperation({ kind: "update", state: "cancelled" }), true);
  assert.equal(canRetryOperation({ kind: "update", state: "running" }), false);
  assert.equal(canRetryOperation({ kind: "update", state: "pending_restart" }), false);
  assert.equal(canRetryOperation({ kind: "ocr_install", state: "failed" }), true);
  assert.equal(canRetryOperation({ kind: "import", state: "failed" }), false);

  const runningPrepA = op({ id: "p-a", kind: "prepare", deployment_id: "dep-a", state: "running" });
  const runningInstall = op({ id: "inst-1", kind: "install", asset_kind: "model", state: "running" });
  const pendingRestart = op({ id: "upd-0", kind: "update", state: "pending_restart" });

  // prepare 只与同目标实例的 prepare 冲突，不禁用其他实例或安装任务
  assert.equal(
    findConflictingRunningOp(
      { id: "old-b", kind: "prepare", deployment_id: "dep-b" },
      [runningPrepA, runningInstall, pendingRestart],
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
  // pending_restart 不阻塞任何新任务
  assert.equal(
    findConflictingRunningOp({ id: "old-i", kind: "ocr_install" }, [pendingRestart]),
    undefined,
  );
  // install 与 ocr_install / fallback_cpu / update 冲突
  assert.equal(
    findConflictingRunningOp({ id: "old-o", kind: "ocr_install" }, [runningInstall])?.id,
    "inst-1",
  );
  assert.equal(
    findConflictingRunningOp({ id: "old-u", kind: "update" }, [runningPrepA])?.id,
    "p-a",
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

test("pickDeploymentPrepareOp / pickDeploymentFallbackOp / getDeploymentDisplayName: 默认实例兼容", () => {
  const defaultDep = { id: "HY-MT1.5-1.8B-Q4_K_M.gguf", default: true, model: "HY-MT1.5-1.8B-Q4_K_M.gguf" };
  const namedDep = { id: "fast-slot", default: false, model: "Qwen3-4B.gguf" };

  assert.equal(getDeploymentDisplayName(defaultDep, false), "默认实例");
  assert.equal(getDeploymentDisplayName(defaultDep, true), "Default instance");
  assert.equal(getDeploymentDisplayName(namedDep, false), "fast-slot");

  const ops = [
    op({ id: "p-old", kind: "prepare", deployment_id: "default", state: "failed", updated_at: "2026-12-24T01:00:00Z" }),
    op({ id: "p-new", kind: "prepare", deployment_id: "HY-MT1.5-1.8B-Q4_K_M.gguf", state: "running", updated_at: "2026-12-24T01:05:00Z" }),
    op({ id: "p-named", kind: "prepare", deployment_id: "fast-slot", state: "running", updated_at: "2026-12-24T01:02:00Z" }),
    op({ id: "fb-def", kind: "fallback_cpu", deployment_id: "HY-MT1.5-1.8B-Q4_K_M.gguf", state: "running", updated_at: "2026-12-24T01:06:00Z" }),
  ];

  assert.equal(pickDeploymentPrepareOp(ops, defaultDep)?.id, "p-new");
  assert.equal(pickDeploymentPrepareOp(ops, namedDep)?.id, "p-named");
  assert.equal(pickDeploymentPrepareOp(ops, { id: "other", default: false, model: "X" }), undefined);
  assert.equal(pickDeploymentFallbackOp(ops, defaultDep)?.id, "fb-def");
  assert.equal(pickDeploymentFallbackOp(ops, namedDep), undefined);
});

test("formatBackendResolution: auto 后端匹配结果与原因文案", () => {
  assert.equal(
    formatBackendResolution(
      { backend_requested: "auto", backend_resolved: "cuda", backend_reason: "cuda_detected", backend_gpu: "RTX 3070" },
      "zh-CN",
    ),
    "自动匹配：NVIDIA CUDA（检测到 RTX 3070）",
  );
  assert.equal(
    formatBackendResolution(
      { backend_requested: "auto", backend_resolved: "cpu", backend_reason: "cuda_asset_missing_fallback_cpu", backend_gpu: "RTX 3070" },
      "zh-CN",
    ),
    "自动匹配：CPU（检测到 RTX 3070，但暂无对应 CUDA 发行包，已回退 CPU）",
  );
  assert.equal(
    formatBackendResolution(
      { backend_requested: "auto", backend_resolved: "metal", backend_reason: "metal_apple_silicon" },
      "zh-CN",
    ),
    "自动匹配：Apple Metal（Apple Silicon）",
  );
  assert.equal(
    formatBackendResolution(
      { backend_requested: "auto", backend_resolved: "cpu", backend_reason: "no_cuda_detected" },
      "zh-CN",
    ),
    "自动匹配：CPU（未检测到可用 NVIDIA CUDA）",
  );
  assert.equal(
    formatBackendResolution(
      { backend_requested: "cuda", backend_resolved: "cuda", backend_reason: "explicit" },
      "zh-CN",
    ),
    null,
  );
  assert.equal(formatBackendResolution(null, "zh-CN"), null);
});

test("extractLatestInstallOp: 按 asset_kind 与 asset_id 选择，running 优先", () => {
  const ops = [
    op({ id: "eng-done", kind: "install", asset_kind: "engine", asset_id: "e1", state: "success", updated_at: "2026-12-24T02:00:00Z" }),
    op({ id: "eng-run", kind: "install", asset_kind: "engine", asset_id: "e2", state: "running", updated_at: "2026-12-24T01:00:00Z" }),
    op({ id: "m-a", kind: "install", asset_kind: "model", asset_id: "A.gguf", state: "failed", updated_at: "2026-12-24T01:30:00Z" }),
    op({ id: "m-b", kind: "install", asset_kind: "model", asset_id: "B.gguf", state: "running", updated_at: "2026-12-24T01:10:00Z" }),
  ];
  assert.equal(extractLatestInstallOp(ops, "engine")?.id, "eng-run");
  assert.equal(extractLatestInstallOp(ops, "model", "A.gguf")?.id, "m-a");
  assert.equal(extractLatestInstallOp(ops, "model", "B.gguf")?.id, "m-b");
  assert.equal(extractLatestInstallOp(ops, "model", "C.gguf"), undefined);
});
