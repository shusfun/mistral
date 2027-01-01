import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createOperationNotifier,
  type OperationToastOptions,
} from "../src/app/operation-notices";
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

function createHarness(opts?: { hidden?: boolean }) {
  const toasts: Array<{ message: string; tone: "info" | "success"; options: OperationToastOptions }> = [];
  const navigated: RouteId[] = [];

  const notify = createOperationNotifier({
    navigateRoute: (r) => navigated.push(r),
    toast: (message, tone, options) => {
      toasts.push({ message, tone, options });
    },
    isHidden: () => opts?.hidden ?? false,
  });

  return { notify, toasts, navigated };
}

test("wd-app-notifier: 首次加载只记录已完成操作，不弹提示", () => {
  const h = createHarness();
  h.notify([makeOp({ id: "op-old", state: "success", kind: "install" })], "zh-CN");
  assert.equal(h.toasts.length, 0);

  h.notify([makeOp({ id: "op-old", state: "success", kind: "install" })], "zh-CN");
  assert.equal(h.toasts.length, 0);
});

test("wd-app-notifier: glossary_curate 跳过步骤走 info", () => {
  const h = createHarness();
  h.notify([], "zh-CN");
  h.notify(
    [
      makeOp({ id: "op-curate-1", kind: "glossary_curate", step: "no_pending", detail: "" }),
      makeOp({ id: "op-curate-2", kind: "glossary_curate", step: "no_new_cache", detail: "暂无新增译文缓存" }),
    ],
    "zh-CN",
  );
  assert.equal(h.toasts.length, 2);
  assert.equal(h.toasts[0].tone, "info");
  assert.equal(h.toasts[0].message, "没有待确认术语");
  h.toasts[0].options.onAction();
  assert.deepEqual(h.navigated, ["glossary"]);
  assert.equal(h.toasts[1].message, "暂无新增译文缓存");
});

test("wd-app-notifier: 成功完成只提示一次不重复，隐藏时不弹 toast", () => {
  const h = createHarness();
  h.notify([makeOp({ id: "op-run", kind: "install", state: "running" })], "en-US");
  assert.equal(h.toasts.length, 0);

  const done = makeOp({ id: "op-run", kind: "install", state: "success", asset_id: "hy-mt-1.8b" });
  h.notify([done], "en-US");
  assert.equal(h.toasts.length, 1);
  assert.equal(h.toasts[0].tone, "success");
  assert.equal(h.toasts[0].options.actionLabel, "Open");

  h.notify([done], "en-US");
  assert.equal(h.toasts.length, 1);

  const hidden = createHarness({ hidden: true });
  hidden.notify([], "zh-CN");
  hidden.notify([makeOp({ id: "op-h1", kind: "install" })], "zh-CN");
  assert.equal(hidden.toasts.length, 0);
});
