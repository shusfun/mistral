import assert from "node:assert/strict";
import test from "node:test";
import { isExtensionOutdated } from "../src/pages/connection/model";

test("B6: isExtensionOutdated 按版本号大小比较而非字符串相等", () => {
  assert.equal(isExtensionOutdated("0.2.13", "0.2.12"), false);
  assert.equal(isExtensionOutdated("0.2.11", "0.2.12"), true);
  assert.equal(isExtensionOutdated("0.2.12", "0.2.12"), false);
  assert.equal(isExtensionOutdated("v0.2.10", "0.2.9"), false);
  assert.equal(isExtensionOutdated("0.2.12-beta", "0.2.12"), true);
  assert.equal(isExtensionOutdated("0.2.12", "0.2.12-beta"), false);
  assert.equal(isExtensionOutdated("0.2.12-alpha", "0.2.12-beta"), true);
  assert.equal(isExtensionOutdated("", "0.2.12"), false);
  assert.equal(isExtensionOutdated("0.2.11", ""), false);
  assert.equal(isExtensionOutdated(undefined, "0.2.12"), false);
  assert.equal(isExtensionOutdated("0.2.11", undefined), false);
  assert.equal(isExtensionOutdated(null, null), false);
});
