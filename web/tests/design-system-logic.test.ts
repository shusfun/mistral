import { test } from "node:test";
import assert from "node:assert/strict";
import * as feedback from "@shared/design-system/feedback";

// 复现与验证公共组件的纯逻辑（先红后绿）

test("D-02 掩码占位符识别：纯圆点、星号、中点均被拦下，正常值放行", () => {
  const isMaskedPlaceholder = (feedback as Record<string, unknown>)
    .isMaskedPlaceholder as ((text: string) => boolean) | undefined;
  assert.equal(typeof isMaskedPlaceholder, "function", "应导出 isMaskedPlaceholder");
  assert.equal(isMaskedPlaceholder!("••••••••••••••••"), true);
  assert.equal(isMaskedPlaceholder!("••••••••••••••••••••••••••••••••"), true);
  assert.equal(isMaskedPlaceholder!("********"), true);
  assert.equal(isMaskedPlaceholder!("●●●●"), true);
  assert.equal(isMaskedPlaceholder!("····"), true);
  assert.equal(isMaskedPlaceholder!(""), false);
  assert.equal(isMaskedPlaceholder!("..."), false);
  assert.equal(isMaskedPlaceholder!("abc123def456"), false);
  assert.equal(isMaskedPlaceholder!("sk-test-123456"), false);
});

test("D-02 resolveCopyText：掩码态绝不回退复制掩码占位符", () => {
  const resolveCopyText = (feedback as Record<string, unknown>)
    .resolveCopyText as
    | ((opts: { value: string; masked?: boolean; copyValue?: string }) => string | undefined)
    | undefined;
  assert.equal(typeof resolveCopyText, "function", "应导出 resolveCopyText");

  // 未显示 Token 且未传入真实值时，绝不能复制 value 里的圆点
  assert.equal(
    resolveCopyText!({ value: "••••••••••••••••••••••••••••••••", masked: true }),
    undefined,
  );
  // 即使 caller 误传了 masked 占位符到 copyValue，也要拦截
  assert.equal(
    resolveCopyText!({
      value: "••••••••••••••••",
      masked: true,
      copyValue: "••••••••••••••••",
    }),
    undefined,
  );
  // 传入真实 copyValue 时放行真实值
  assert.equal(
    resolveCopyText!({
      value: "••••••••••••••••",
      masked: true,
      copyValue: "real-secret-token-value",
    }),
    "real-secret-token-value",
  );
  // 非掩码态复制正常值
  assert.equal(
    resolveCopyText!({ value: "http://127.0.0.1:19852", masked: false }),
    "http://127.0.0.1:19852",
  );
});

test("B-08 computeNextFocusIndex：Tab 与 Shift+Tab 焦点循环边界", () => {
  const computeNextFocusIndex = (feedback as Record<string, unknown>)
    .computeNextFocusIndex as
    | ((currentIndex: number, count: number, shiftKey: boolean) => number)
    | undefined;
  assert.equal(typeof computeNextFocusIndex, "function", "应导出 computeNextFocusIndex");

  assert.equal(computeNextFocusIndex!(0, 0, false), -1);
  assert.equal(computeNextFocusIndex!(0, 3, false), 1);
  assert.equal(computeNextFocusIndex!(2, 3, false), 0); // 末尾 Tab 回到第一个
  assert.equal(computeNextFocusIndex!(-1, 3, false), 0); // 焦点在外 Tab 回到第一个
  assert.equal(computeNextFocusIndex!(0, 3, true), 2); // 首位 Shift+Tab 回到最后一个
  assert.equal(computeNextFocusIndex!(2, 3, true), 1);
  assert.equal(computeNextFocusIndex!(-1, 3, true), 2); // 焦点在外 Shift+Tab 回到最后一个
});

test("B-20 feedbackStore.cancelConfirm：宿主卸载时只取消自己的确认框", async () => {
  const store = feedback.feedbackStore as unknown as {
    enqueueConfirmRequest?: (opts: { message: string }) => {
      id: number;
      promise: Promise<boolean>;
    };
    cancelConfirm?: (id: number) => boolean;
    getConfirmQueueLength: () => number;
    resolveActiveConfirm: (accepted: boolean) => void;
  };
  assert.equal(
    typeof store.enqueueConfirmRequest,
    "function",
    "应提供 enqueueConfirmRequest",
  );
  assert.equal(typeof store.cancelConfirm, "function", "应提供 cancelConfirm");

  const first = store.enqueueConfirmRequest!({ message: "第一个确认" });
  const second = store.enqueueConfirmRequest!({ message: "第二个确认" });
  assert.equal(store.getConfirmQueueLength(), 2);

  // 取消第一个（当前激活项）应立即 resolve(false) 且队列剩下一个
  assert.equal(store.cancelConfirm!(first.id), true);
  assert.equal(await first.promise, false);
  assert.equal(store.getConfirmQueueLength(), 1);

  // 重复取消返回 false
  assert.equal(store.cancelConfirm!(first.id), false);

  // 取消剩余项清理测试状态
  assert.equal(store.cancelConfirm!(second.id), true);
  assert.equal(await second.promise, false);
  assert.equal(store.getConfirmQueueLength(), 0);
});

test("NumberStepper title 不生成「减小undefined」", () => {
  const formatStepperTitle = (feedback as Record<string, unknown>)
    .formatStepperTitle as
    | ((action: "decrease" | "increase", title: string | undefined, en: boolean) => string)
    | undefined;
  assert.equal(typeof formatStepperTitle, "function", "应导出 formatStepperTitle");

  assert.equal(formatStepperTitle!("decrease", undefined, false), "减小");
  assert.equal(formatStepperTitle!("increase", undefined, false), "增大");
  assert.equal(formatStepperTitle!("decrease", undefined, true), "Decrease");
  assert.equal(formatStepperTitle!("increase", undefined, true), "Increase");
  assert.equal(formatStepperTitle!("decrease", "上下文长度", false), "减小上下文长度");
  assert.equal(formatStepperTitle!("increase", "Context", true), "Increase Context");
});

test("B-08 hasActiveTopPopover：忽略下层已存在的 popover，仅认新开的最上层 popover", () => {
  const hasActiveTopPopover = (feedback as Record<string, unknown>)
    .hasActiveTopPopover as
    | ((openIds: readonly string[], staleIds: ReadonlySet<string>) => boolean)
    | undefined;
  assert.equal(typeof hasActiveTopPopover, "function", "应导出 hasActiveTopPopover");

  const stale = new Set(["bg-menu-1"]);
  assert.equal(hasActiveTopPopover!(["bg-menu-1"], stale), false);
  assert.equal(hasActiveTopPopover!(["bg-menu-1", "dlg-combo-2"], stale), true);
  assert.equal(hasActiveTopPopover!([], stale), false);
});
