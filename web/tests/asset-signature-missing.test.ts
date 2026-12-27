import { test } from "node:test";
import assert from "node:assert/strict";
import { ERROR_DICTIONARY, resolveError } from "@shared/design-system/errors";
import "../src/manager-errors";
import { resolvePageError } from "../../extension/src/inpage/errors-lite";

test("asset_signature_missing 在 Web 与扩展字典中有明确双语人话文案和动作", () => {
  const fallbackZh = resolveError("definitely_unknown_code_sig", "zh-CN").message;
  const fallbackEn = resolveError("definitely_unknown_code_sig", "en").message;

  const entry = ERROR_DICTIONARY.asset_signature_missing;
  assert.ok(entry, "ERROR_DICTIONARY 应包含 asset_signature_missing");

  const webZh = resolveError("asset_signature_missing", "zh-CN");
  const webEn = resolveError("asset_signature_missing", "en");
  assert.equal(webZh.isKnown, true);
  assert.equal(webEn.isKnown, true);
  assert.notEqual(webZh.message, fallbackZh);
  assert.notEqual(webEn.message, fallbackEn);
  assert.equal(webZh.message.includes("asset_signature_missing"), false);
  assert.equal(webEn.message.includes("asset_signature_missing"), false);
  assert.match(webZh.message, /缺少签名/);
  assert.match(webZh.message, /已经安装的引擎不受影响/);
  assert.match(webEn.message, /missing a signature/i);
  assert.match(webEn.message, /unaffected/i);

  const webWithAssetZh = resolveError(
    "asset_signature_missing: mistralrs-cuda-x86_64-pc-windows-msvc.zip",
    "zh-CN",
  );
  assert.equal(webWithAssetZh.code, "asset_signature_missing");
  assert.match(webWithAssetZh.message, /缺少签名/);
  assert.equal(webWithAssetZh.message.includes("asset_signature_missing"), false);

  const extZh = resolvePageError("asset_signature_missing", "zh-CN");
  const extEn = resolvePageError("asset_signature_missing", "en");
  assert.notEqual(extZh.message, "翻译未能完成。");
  assert.notEqual(extEn.message, "Translation did not complete.");
  assert.equal(extZh.message.includes("asset_signature_missing"), false);
  assert.equal(extEn.message.includes("asset_signature_missing"), false);
  assert.match(extZh.message, /缺少签名/);
  assert.match(extZh.message, /已经安装的引擎不受影响/);
  assert.match(extEn.message, /missing a signature/i);
  assert.match(extEn.message, /unaffected/i);
  assert.equal(extZh.action?.kind, "open-manager");
  assert.equal(extEn.action?.kind, "open-manager");
});
