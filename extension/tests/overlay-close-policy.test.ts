import test from "node:test";
import assert from "node:assert/strict";
import {
  createOverlayStack,
  decideOverlayClose,
} from "@shared/design-system/overlay-policy";

// 抽屉与弹窗共用的关闭规则：点遮罩一律不关；X、取消、Esc 才关；有未保存修改先确认；Esc 只交给最上层且没有展开的下拉。
const base = { dirty: false, closable: true, isTop: true, popoverOpen: false };

test("点遮罩不关闭抽屉或弹窗，不管有没有改动", () => {
  assert.equal(decideOverlayClose("backdrop", base), "ignore");
  assert.equal(
    decideOverlayClose("backdrop", { ...base, dirty: true }),
    "ignore",
  );
});

test("有未保存修改时 Esc、X、取消都先确认", () => {
  for (const source of ["escape", "close-button", "cancel"] as const) {
    assert.equal(
      decideOverlayClose(source, { ...base, dirty: true }),
      "confirm",
      source,
    );
  }
});

test("没有修改时 Esc、X、取消直接关", () => {
  for (const source of ["escape", "close-button", "cancel"] as const) {
    assert.equal(decideOverlayClose(source, base), "close", source);
  }
});

test("下拉展开时 Esc 只收起下拉，不动抽屉", () => {
  assert.equal(
    decideOverlayClose("escape", { ...base, popoverOpen: true }),
    "ignore",
  );
  assert.equal(
    decideOverlayClose("escape", { ...base, dirty: true, popoverOpen: true }),
    "ignore",
  );
});

test("Esc 只交给最上层：确认框盖在抽屉上时，抽屉不响应", () => {
  assert.equal(
    decideOverlayClose("escape", { ...base, dirty: true, isTop: false }),
    "ignore",
  );
});

test("不可关闭的弹窗（必须先做选择）什么方式都不关", () => {
  for (const source of [
    "escape",
    "close-button",
    "cancel",
    "backdrop",
  ] as const) {
    assert.equal(
      decideOverlayClose(source, { ...base, closable: false }),
      "ignore",
      source,
    );
  }
});

test("浮层栈按打开顺序判断最上层，关掉上层后下层恢复", () => {
  const stack = createOverlayStack();
  const drawer = stack.push();
  assert.ok(stack.isTop(drawer));
  const confirm = stack.push();
  assert.ok(stack.isTop(confirm));
  assert.ok(!stack.isTop(drawer));
  stack.remove(confirm);
  assert.ok(stack.isTop(drawer));
  stack.remove(drawer);
  assert.equal(stack.size(), 0);
});
