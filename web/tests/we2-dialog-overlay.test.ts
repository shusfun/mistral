// 复现：页面进场动画 fill-mode=both 让 transform 常驻页面容器，页内弹窗（DangerConfirm）的
// position: fixed 遮罩被困在页面区域，盖不住侧栏（真机截图 channels__dialog-delete / cache__dialog-clear-all）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../../shared/design-system/components.css", import.meta.url), "utf8");

test("页面进场动画结束后不在容器上留 transform（fill-mode 不得为 both/forwards）", () => {
  const uses = [...css.matchAll(/animation:\s*ds-page-enter[^;]*;/g)].map((m) => m[0]);
  assert.ok(uses.length > 0, "应能找到 ds-page-enter 的使用点");
  for (const u of uses) {
    assert.doesNotMatch(u, /\b(both|forwards)\b/, `会让 transform 常驻、困住页内弹窗遮罩：${u}`);
  }
});
