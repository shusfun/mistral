import { test } from "node:test";
import assert from "node:assert/strict";
import { computeNavBadges, isEditableElementFocused } from "../src/nav-badges";

test("computeNavBadges：本地模型运行中计数", () => {
  const b1 = computeNavBadges({ runningDeployments: 1 });
  assert.deepEqual(b1["local-models"], { count: 1, tone: "info" });

  const b2 = computeNavBadges({ runningDeployments: 0 });
  assert.equal(b2["local-models"], undefined);
});

test("isEditableElementFocused：识别输入框与可编辑区域", () => {
  assert.equal(isEditableElementFocused(null), false);
  assert.equal(isEditableElementFocused({ tagName: "INPUT" }), true);
  assert.equal(isEditableElementFocused({ tagName: "TEXTAREA" }), true);
  assert.equal(isEditableElementFocused({ tagName: "SELECT" }), true);
  assert.equal(isEditableElementFocused({ tagName: "BUTTON" }), false);
  assert.equal(isEditableElementFocused({ tagName: "DIV", isContentEditable: true }), true);
});
