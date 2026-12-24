import assert from "node:assert/strict";
import test from "node:test";
import {
  T3_POWERTOOLS_GUIDE_EN,
  T3_POWERTOOLS_GUIDE_ZH,
  getT3PowerToolsGuide,
} from "../src/connection-hints";

test("P1: t3_powertools 无已授权客户端时显示中英文接入说明", () => {
  assert.equal(getT3PowerToolsGuide([], false), T3_POWERTOOLS_GUIDE_ZH);
  assert.equal(getT3PowerToolsGuide([], true), T3_POWERTOOLS_GUIDE_EN);
  assert.equal(
    getT3PowerToolsGuide([{ client_type: "browser_extension" }], false),
    T3_POWERTOOLS_GUIDE_ZH,
  );
  assert.equal(
    getT3PowerToolsGuide([{ client_type: "browser_extension" }], true),
    T3_POWERTOOLS_GUIDE_EN,
  );
  // 缺省 client_type 视作浏览器扩展
  assert.equal(
    getT3PowerToolsGuide([{} as { client_type?: "browser_extension" }], false),
    T3_POWERTOOLS_GUIDE_ZH,
  );
});

test("P1: t3_powertools 已有已授权客户端时不显示接入说明", () => {
  assert.equal(getT3PowerToolsGuide([{ client_type: "t3_powertools" }], false), null);
  assert.equal(getT3PowerToolsGuide([{ client_type: "t3_powertools" }], true), null);
  assert.equal(
    getT3PowerToolsGuide(
      [{ client_type: "browser_extension" }, { client_type: "t3_powertools" }],
      false,
    ),
    null,
  );
});

test("P1: 接入说明文案包含自动发起、6 位码与允许提示", () => {
  assert.ok(T3_POWERTOOLS_GUIDE_ZH.includes("T3 PowerTools"));
  assert.ok(T3_POWERTOOLS_GUIDE_ZH.includes("6 位码"));
  assert.ok(T3_POWERTOOLS_GUIDE_ZH.includes("允许"));
  assert.ok(T3_POWERTOOLS_GUIDE_EN.includes("T3 PowerTools"));
  assert.ok(T3_POWERTOOLS_GUIDE_EN.includes("6-digit code"));
  assert.ok(T3_POWERTOOLS_GUIDE_EN.includes("Allow"));
});
