import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createOperationNotifier,
  type OperationToastOptions,
} from "../src/app/operation-notices";
import { computeNavBadges } from "../src/nav-badges";
import type { OperationItem, RouteId } from "../src/types";

function makeOp(overrides: Partial<OperationItem>): OperationItem {
  return {
    id: "op-1",
    kind: "install",
    state: "success",
    progress: 1,
    total: 1,
    step: "ready",
    trace_id: "trace-1",
    updated_at: "2026-12-26T12:00:00Z",
    ...overrides,
  };
}

function createHarness(opts?: {
  isDesktopMode?: boolean;
  hidden?: boolean;
  nativeResult?: unknown;
  nativeReject?: boolean;
}) {
  const toasts: Array<{ message: string; tone: "info" | "success"; options: OperationToastOptions }> = [];
  const navigated: RouteId[] = [];
  const nativeCalls: Array<[string, string, string]> = [];
  let reloadCount = 0;

  const notify = createOperationNotifier({
    navigateRoute: (r) => navigated.push(r),
    reloadModels: () => {
      reloadCount += 1;
    },
    toast: (message, tone, options) => {
      toasts.push({ message, tone, options });
    },
    nativeCommand: async (kind, value, trace) => {
      nativeCalls.push([kind, value, trace]);
      if (opts?.nativeReject) throw new Error("bridge unavailable");
      return opts?.nativeResult ?? true;
    },
    isDesktopMode: opts?.isDesktopMode ?? false,
    isHidden: () => opts?.hidden ?? false,
  });

  return {
    notify,
    toasts,
    navigated,
    nativeCalls,
    getReloadCount: () => reloadCount,
  };
}

test("wd-app-notifier: 首次加载只记录已完成操作，不弹提示也不刷新模型", () => {
  const h = createHarness();
  h.notify([makeOp({ id: "op-old", state: "success", kind: "install" })], "zh-CN");
  assert.equal(h.toasts.length, 0);
  assert.equal(h.nativeCalls.length, 0);
  assert.equal(h.getReloadCount(), 0);

  // 再次推送同一条已完成操作仍不提示
  h.notify([makeOp({ id: "op-old", state: "success", kind: "install" })], "zh-CN");
  assert.equal(h.toasts.length, 0);
  assert.equal(h.getReloadCount(), 0);
});

test("wd-app-notifier: update already_current 不弹提示也不刷新模型", () => {
  const h = createHarness();
  h.notify([], "zh-CN");
  h.notify([makeOp({ id: "op-upd", kind: "update", step: "already_current" })], "zh-CN");
  assert.equal(h.toasts.length, 0);
  assert.equal(h.nativeCalls.length, 0);
  assert.equal(h.getReloadCount(), 0);
});

test("wd-app-notifier: glossary_curate 跳过步骤走 info 且不刷新模型", () => {
  const h = createHarness();
  h.notify([], "zh-CN");
  h.notify(
    [
      makeOp({
        id: "op-curate-1",
        kind: "glossary_curate",
        step: "no_pending",
        detail: "",
      }),
      makeOp({
        id: "op-curate-2",
        kind: "glossary_curate",
        step: "no_new_cache",
        detail: "暂无新增译文缓存",
      }),
    ],
    "zh-CN",
  );
  assert.equal(h.toasts.length, 2);
  assert.equal(h.toasts[0].tone, "info");
  assert.equal(h.toasts[0].message, "没有待确认术语");
  assert.equal(h.toasts[0].options.dedupeKey, "op:op-curate-1:success");
  assert.equal(h.toasts[0].options.actionLabel, "查看");
  h.toasts[0].options.onAction();
  assert.deepEqual(h.navigated, ["glossary"]);

  assert.equal(h.toasts[1].tone, "info");
  assert.equal(h.toasts[1].message, "暂无新增译文缓存");
  assert.equal(h.getReloadCount(), 0);
});

test("wd-app-notifier: 成功完成只提示一次不重复，按任务类型决定是否刷新模型", () => {
  const h = createHarness();
  h.notify([makeOp({ id: "op-run", kind: "install", state: "running" })], "en-US");
  assert.equal(h.toasts.length, 0);

  const done = makeOp({ id: "op-run", kind: "install", state: "success", asset_id: "hy-mt-1.8b" });
  h.notify([done], "en-US");
  assert.equal(h.toasts.length, 1);
  assert.equal(h.toasts[0].tone, "success");
  assert.equal(h.toasts[0].options.actionLabel, "Open");
  assert.equal(h.getReloadCount(), 1);

  // 重复推送同一完成态不重复提示、不重复刷新
  h.notify([done], "en-US");
  assert.equal(h.toasts.length, 1);
  assert.equal(h.getReloadCount(), 1);

  // 非模型类任务不触发 reloadModels
  h.notify([done, makeOp({ id: "op-ocr", kind: "ocr_install", state: "success" })], "en-US");
  assert.equal(h.toasts.length, 2);
  assert.equal(h.getReloadCount(), 1);
});

test("wd-app-notifier: 桌面端通知失败或返回 false 时回退 toast，成功时不重复弹", async () => {
  const okHarness = createHarness({ isDesktopMode: true, nativeResult: true, hidden: true });
  okHarness.notify([], "zh-CN");
  okHarness.notify([makeOp({ id: "op-d1", kind: "ocr_install" })], "zh-CN");
  await Promise.resolve();
  assert.equal(okHarness.nativeCalls.length, 1);
  assert.equal(okHarness.toasts.length, 0);

  const falseHarness = createHarness({ isDesktopMode: true, nativeResult: false, hidden: true });
  falseHarness.notify([], "zh-CN");
  falseHarness.notify([makeOp({ id: "op-d2", kind: "ocr_install" })], "zh-CN");
  await Promise.resolve();
  assert.equal(falseHarness.toasts.length, 1);
  assert.equal(falseHarness.toasts[0].tone, "success");

  const errHarness = createHarness({ isDesktopMode: true, nativeReject: true, hidden: true });
  errHarness.notify([], "zh-CN");
  errHarness.notify([makeOp({ id: "op-d3", kind: "ocr_install" })], "zh-CN");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(errHarness.toasts.length, 1);
  assert.equal(errHarness.toasts[0].tone, "success");
});

test("wd-app-notifier: 网页端页面隐藏时不弹 toast", () => {
  const h = createHarness({ isDesktopMode: false, hidden: true });
  h.notify([], "zh-CN");
  h.notify([makeOp({ id: "op-h1", kind: "install" })], "zh-CN");
  assert.equal(h.toasts.length, 0);
  assert.equal(h.getReloadCount(), 1);
});

test("wd-app-notifier: computeNavBadges pendingGlossary=3 返回 glossary 角标 3", () => {
  const badges = computeNavBadges({
    pendingGlossary: 3,
    runningOps: 0,
    runningDeployments: 0,
  });
  assert.deepEqual(badges.glossary, { count: 3, tone: "attention" });
});
