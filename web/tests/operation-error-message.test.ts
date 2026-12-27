import { test } from "node:test";
import assert from "node:assert/strict";
import { formatOperationErrorMessage } from "../src/operation-labels";
import "../src/manager-errors";

test("formatOperationErrorMessage: 缺签名时带出资产名并展示双语人话", () => {
  const assetName = "mistralrs-cuda-x86_64-pc-windows-msvc.zip";
  const zh = formatOperationErrorMessage(
    {
      error: "asset_signature_missing",
      asset_id: assetName,
      detail: `asset_signature_missing: ${assetName}`,
    },
    "zh-CN",
  );
  const en = formatOperationErrorMessage(
    {
      error: "asset_signature_missing",
      asset_id: assetName,
      detail: `asset_signature_missing: ${assetName}`,
    },
    "en",
  );
  assert.ok(zh.includes(assetName));
  assert.match(zh, /缺少签名/);
  assert.match(zh, /已经安装的引擎不受影响/);
  assert.equal(zh.includes("asset_signature_missing"), false);

  assert.ok(en.includes(assetName));
  assert.match(en, /missing a signature/i);
  assert.match(en, /unaffected/i);
  assert.equal(en.includes("asset_signature_missing"), false);
});

test("formatOperationErrorMessage: asset_id 为空时可从 detail 提取资产名，通用占位文本不拼出英文", () => {
  const assetName = "mistralrs-cpu-x86_64-apple-darwin.tar.gz";
  const fromDetail = formatOperationErrorMessage(
    {
      error: "asset_signature_missing",
      detail: `asset_signature_missing: ${assetName}`,
    },
    "zh-CN",
  );
  assert.ok(fromDetail.includes(assetName));

  const generic = formatOperationErrorMessage(
    {
      error: "asset_signature_missing",
      detail: "asset_signature_missing: signature URL is missing",
    },
    "zh-CN",
  );
  assert.equal(generic.includes("signature URL is missing"), false);
  assert.match(generic, /缺少签名/);
});
