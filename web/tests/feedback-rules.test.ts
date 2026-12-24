import { test } from "node:test";
import assert from "node:assert/strict";
import { feedbackStore, toast } from "@shared/design-system/feedback";

test("toast: error 默认 8 秒自动消失，其余语气默认 4.5 秒，且悬停暂停/恢复精确计时", (t) => {
  feedbackStore.clearToasts();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });

  const errItem = toast("出错了", "error");
  const okItem = toast("已保存", "success");
  assert.equal(feedbackStore.getToasts().length, 2);

  // 4.499s 后成功提示仍在
  t.mock.timers.tick(4499);
  assert.equal(feedbackStore.getToasts().length, 2);

  // 4.5s 后成功提示消失，错误提示仍在
  t.mock.timers.tick(1);
  assert.deepEqual(
    feedbackStore.getToasts().map((x) => x.id),
    [errItem.id],
  );

  // 在 5.5s 时悬停错误提示（剩余 2.5s），再过 10s 不应消失
  t.mock.timers.tick(1000);
  feedbackStore.pauseToast(errItem.id as number);
  t.mock.timers.tick(10_000);
  assert.equal(feedbackStore.getToasts().length, 1);

  // 恢复后 2.499s 仍在，2.5s 后消失
  feedbackStore.resumeToast(errItem.id as number);
  t.mock.timers.tick(2499);
  assert.equal(feedbackStore.getToasts().length, 1);
  t.mock.timers.tick(1);
  assert.equal(feedbackStore.getToasts().length, 0);
  assert.notEqual(okItem.id, errItem.id);
});

test("toast: dedupeKey 同 key 替换内容并重置计时，不叠加多条", (t) => {
  feedbackStore.clearToasts();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 2_000_000 });

  const first = toast("第一次失败", "error", { dedupeKey: "ch:1:test" });
  t.mock.timers.tick(6000);
  assert.equal(feedbackStore.getToasts().length, 1);

  const second = toast("第二次失败", "error", { dedupeKey: "ch:1:test" });
  assert.equal(feedbackStore.getToasts().length, 1);
  assert.equal(second.id, first.id);
  assert.equal(feedbackStore.getToasts()[0].message, "第二次失败");

  // 原先 8s 到点（再过 2s）不应消失，因为计时已重置为新的 8s
  t.mock.timers.tick(2000);
  assert.equal(feedbackStore.getToasts().length, 1);

  // 距第二次满 8s（再过 6s）后才消失
  t.mock.timers.tick(6000);
  assert.equal(feedbackStore.getToasts().length, 0);
});

test("toast: 超过 4 条时淘汰最旧条目且不泄漏定时器", (t) => {
  feedbackStore.clearToasts();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 3_000_000 });

  toast("t1", "info");
  toast("t2", "info");
  toast("t3", "info");
  toast("t4", "info");
  toast("t5", "info");
  assert.deepEqual(
    feedbackStore.getToasts().map((x) => x.message),
    ["t2", "t3", "t4", "t5"],
  );
  t.mock.timers.tick(4500);
  assert.equal(feedbackStore.getToasts().length, 0);
});

test("feedbackStore.clearBannersExcept: 路由切换只保留当前页及全局弹窗 scope", () => {
  feedbackStore.clearBannersExcept([]);
  feedbackStore.setBanner("overview", "info", "概览提示");
  feedbackStore.setBanner("updates-check", "info", "更新提示");
  feedbackStore.setBanner("updates-storage", "error", "存储错误");
  feedbackStore.setBanner("dep-editor", "warning", "部署警告");
  feedbackStore.setBanner("login-modal", "error", "登录错误");

  // 切到 updates 页：保留 updates 前缀和 login-modal
  feedbackStore.clearBannersExcept(["login-modal", "updates"]);
  assert.equal(feedbackStore.getBanner("overview"), undefined);
  assert.equal(feedbackStore.getBanner("dep-editor"), undefined);
  assert.equal(feedbackStore.getBanner("updates-check")?.message, "更新提示");
  assert.equal(feedbackStore.getBanner("updates-storage")?.message, "存储错误");
  assert.equal(feedbackStore.getBanner("login-modal")?.message, "登录错误");

  // 清理测试残留
  feedbackStore.clearBannersExcept([]);
});
