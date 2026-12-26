import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { feedbackStore } from "../../shared/design-system/feedback";

// B1 复现用例：弹窗或抽屉打开时，新提示条必须排队不渲染且暂停计时；全部关闭后再依次展示并恢复计时。

function resetStore() {
  feedbackStore.clearToasts();
  const s = feedbackStore as unknown as {
    setOverlayOpen?: (kind: "modal" | "drawer", open: boolean, id: string) => void;
  };
  s.setOverlayOpen?.("modal", false, "m1");
  s.setOverlayOpen?.("modal", false, "m2");
  s.setOverlayOpen?.("drawer", false, "d1");
  s.setOverlayOpen?.("drawer", false, "d2");
}

beforeEach(() => {
  resetStore();
});

afterEach(() => {
  resetStore();
});

test("B1: modal 打开时新提示条排队不渲染，关闭后出现 1 条且 error 同样排队", () => {
  feedbackStore.setOverlayOpen("modal", true, "m1");
  assert.equal(feedbackStore.isOverlayOpen(), true);

  feedbackStore.pushToast("x", "info");
  assert.equal(feedbackStore.getVisibleToasts().length, 0);

  feedbackStore.pushToast("boom", "error");
  assert.equal(feedbackStore.getVisibleToasts().length, 0);

  feedbackStore.setOverlayOpen("modal", false, "m1");
  assert.equal(feedbackStore.isOverlayOpen(), false);
  const visible = feedbackStore.getVisibleToasts();
  assert.equal(visible.length, 2);
  assert.equal(visible[0].message, "x");
  assert.equal(visible[1].message, "boom");
});

test("B1: modal 打开期间新 push 的提示条计时不流逝，关闭后才开始倒计时", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

  feedbackStore.setOverlayOpen("modal", true, "m1");
  feedbackStore.pushToast("queued-info", "info", 4500);
  assert.equal(feedbackStore.getVisibleToasts().length, 0);

  // 弹窗打开 10 秒：不应消耗 4.5s 计时器
  t.mock.timers.tick(10_000);
  assert.equal(feedbackStore.getVisibleToasts().length, 0);

  feedbackStore.setOverlayOpen("modal", false, "m1");
  assert.equal(feedbackStore.getVisibleToasts().length, 1);

  // 关闭后过了 4.4s 仍在显示
  t.mock.timers.tick(4400);
  assert.equal(feedbackStore.getVisibleToasts().length, 1);

  // 再过 200ms 自动消失
  t.mock.timers.tick(200);
  assert.equal(feedbackStore.getVisibleToasts().length, 0);
});

test("B1: 已有提示条在 modal 打开期间暂停计时，关闭后从剩余时间恢复", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

  feedbackStore.pushToast("existing", "info", 4000);
  assert.equal(feedbackStore.getVisibleToasts().length, 1);

  t.mock.timers.tick(1500);
  assert.equal(feedbackStore.getVisibleToasts().length, 1);

  feedbackStore.setOverlayOpen("modal", true, "m1");
  assert.equal(feedbackStore.getVisibleToasts().length, 0);

  // 打开 8 秒期间计时暂停
  t.mock.timers.tick(8000);
  feedbackStore.setOverlayOpen("modal", false, "m1");
  assert.equal(feedbackStore.getVisibleToasts().length, 1);

  // 剩余约 2500ms：2400ms 时还在，再过 200ms 消失
  t.mock.timers.tick(2400);
  assert.equal(feedbackStore.getVisibleToasts().length, 1);
  t.mock.timers.tick(200);
  assert.equal(feedbackStore.getVisibleToasts().length, 0);
});

test("B1: 同一 id 重复 open 不重复计，两个 id 叠加打开关一个仍排队，全关才出", () => {
  feedbackStore.setOverlayOpen("modal", true, "m1");
  feedbackStore.setOverlayOpen("modal", true, "m1");
  feedbackStore.pushToast("single", "info");
  assert.equal(feedbackStore.getVisibleToasts().length, 0);

  feedbackStore.setOverlayOpen("modal", false, "m1");
  assert.equal(feedbackStore.isOverlayOpen(), false);
  assert.equal(feedbackStore.getVisibleToasts().length, 1);

  feedbackStore.clearToasts();
  feedbackStore.setOverlayOpen("modal", true, "m1");
  feedbackStore.setOverlayOpen("modal", true, "m2");
  feedbackStore.pushToast("stacked", "info");
  assert.equal(feedbackStore.getVisibleToasts().length, 0);

  feedbackStore.setOverlayOpen("modal", false, "m1");
  assert.equal(feedbackStore.isOverlayOpen(), true);
  assert.equal(feedbackStore.getVisibleToasts().length, 0);

  feedbackStore.setOverlayOpen("modal", false, "m2");
  assert.equal(feedbackStore.isOverlayOpen(), false);
  assert.equal(feedbackStore.getVisibleToasts().length, 1);
});

test("B1: drawer 与 modal 叠加引用计数行为一致", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

  feedbackStore.setOverlayOpen("drawer", true, "d1");
  feedbackStore.setOverlayOpen("drawer", true, "d1");
  feedbackStore.setOverlayOpen("modal", true, "m1");
  feedbackStore.pushToast("in-drawer", "info", 3000);
  assert.equal(feedbackStore.getVisibleToasts().length, 0);

  t.mock.timers.tick(5000);
  feedbackStore.setOverlayOpen("drawer", false, "d1");
  assert.equal(feedbackStore.isOverlayOpen(), true);
  assert.equal(feedbackStore.getVisibleToasts().length, 0);

  feedbackStore.setOverlayOpen("modal", false, "m1");
  assert.equal(feedbackStore.isOverlayOpen(), false);
  assert.equal(feedbackStore.getVisibleToasts().length, 1);

  t.mock.timers.tick(2900);
  assert.equal(feedbackStore.getVisibleToasts().length, 1);
  t.mock.timers.tick(200);
  assert.equal(feedbackStore.getVisibleToasts().length, 0);
});
