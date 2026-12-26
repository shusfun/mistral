import assert from "node:assert/strict";
import test from "node:test";
import { resolveError } from "@shared/design-system/errors";
import "../src/manager-errors";
import {
  computeEffectiveOverlayScale,
  computeOverlayMinFontPx,
  formatOcrSizeLabel,
  formatRemainingSeconds,
  formatStoreCount,
  isRateLimitError,
  isRetryableWarningError,
} from "../src/translate-input";

test("V2-F2: cloud_rate_limited 文案不再承诺自动重试", () => {
  const zh = resolveError("cloud_rate_limited", "zh-CN").message;
  const en = resolveError("cloud_rate_limited", "en").message;
  assert.ok(!zh.includes("自动重试"), `zh message should not promise auto retry: ${zh}`);
  assert.ok(!en.toLowerCase().includes("will be retried"), `en message should not promise auto retry: ${en}`);
});

test("V2-F2: isRetryableWarningError 与 isRateLimitError 区分可自愈与永久错误", () => {
  assert.equal(isRetryableWarningError("cloud_rate_limited"), true);
  assert.equal(isRetryableWarningError("RATE_LIMITED"), true);
  assert.equal(isRetryableWarningError("http_429"), true);
  assert.equal(isRetryableWarningError("timeout"), true);
  assert.equal(isRetryableWarningError("cloud_connection_failed"), true);
  assert.equal(isRetryableWarningError("engine_connection_failed"), true);
  assert.equal(isRetryableWarningError("http_502"), true);
  assert.equal(isRetryableWarningError("http_503"), true);
  assert.equal(isRetryableWarningError("http_504"), true);

  assert.equal(isRetryableWarningError("cloud_upstream_forbidden"), false);
  assert.equal(isRetryableWarningError("cloud_quota_exhausted"), false);
  assert.equal(isRetryableWarningError("cloud_auth_rejected"), false);
  assert.equal(isRetryableWarningError(""), false);
  assert.equal(isRetryableWarningError(undefined), false);
  assert.equal(isRetryableWarningError(null), false);

  assert.equal(isRateLimitError("cloud_rate_limited"), true);
  assert.equal(isRateLimitError("http_429"), true);
  assert.equal(isRateLimitError("cloud_connection_failed"), false);
});

test("V2-F2: formatRemainingSeconds 边界校验", () => {
  assert.equal(formatRemainingSeconds(undefined, 1000), 0);
  assert.equal(formatRemainingSeconds(NaN, 1000), 0);
  assert.equal(formatRemainingSeconds(Infinity, 1000), 0);
  assert.equal(formatRemainingSeconds(1000, NaN), 0);
  assert.equal(formatRemainingSeconds(999, 1000), 0);
  assert.equal(formatRemainingSeconds(1000, 1000), 0);
  assert.equal(formatRemainingSeconds(1001, 1000), 1);
  assert.equal(formatRemainingSeconds(5200, 1000), 5);
  assert.equal(formatRemainingSeconds(6000, 1000), 5);
});

test("V2-F2: formatOcrSizeLabel 在 0/空/负数时显示未知而非 0 B", () => {
  const fmt = (bytes: number) => `${bytes} B`;
  assert.equal(formatOcrSizeLabel(0, "zh-CN", fmt), "大小未知");
  assert.equal(formatOcrSizeLabel(0, "en", fmt), "size unknown");
  assert.equal(formatOcrSizeLabel(-1, "zh-CN", fmt), "大小未知");
  assert.equal(formatOcrSizeLabel(null, "zh-CN", fmt), "大小未知");
  assert.equal(formatOcrSizeLabel(undefined, "zh-CN", fmt), "大小未知");
  assert.equal(formatOcrSizeLabel(NaN, "zh-CN", fmt), "大小未知");
  assert.equal(formatOcrSizeLabel(1024, "zh-CN", fmt), "约 1024 B");
  assert.equal(formatOcrSizeLabel(1024, "en", fmt), "~1024 B");
});

test("V2-F2: formatStoreCount 区分真实 0 与缺失值", () => {
  assert.equal(formatStoreCount(0, "zh-CN"), "0");
  assert.equal(formatStoreCount(12, "zh-CN"), "12");
  assert.equal(formatStoreCount(12.9, "zh-CN"), "12");
  assert.equal(formatStoreCount(undefined, "zh-CN"), "未知");
  assert.equal(formatStoreCount(null, "en"), "Unknown");
  assert.equal(formatStoreCount(-5, "zh-CN"), "未知");
  assert.equal(formatStoreCount(NaN, "zh-CN"), "未知");
});

test("V2-F2: computeOverlayMinFontPx 按图片缩放比换算且不退化 1:1 / 独立预览", () => {
  // 缩小图：1200px 原图在 600px 舞台显示（缩放 0.5x），最小字号为 5px 而非固定 10px。
  assert.equal(computeEffectiveOverlayScale(600, 1200, 1), 0.5);
  assert.equal(computeOverlayMinFontPx(7, 600, 1200, 1), 5);

  // 1:1 展示（或放大展示）与旧逻辑完全一致：下限仍为 10px。
  assert.equal(computeEffectiveOverlayScale(1200, 1200, 1), 1);
  assert.equal(computeOverlayMinFontPx(10, 1200, 1200, 1), 10);
  assert.equal(computeEffectiveOverlayScale(1600, 1200, 1), 1);

  // 独立预览：artwork 1:1，referenceScale = 1.6，下限为 16px（缩放后屏幕 10px）。
  assert.equal(computeEffectiveOverlayScale(1600, 1600, 1.6), 1.6);
  assert.equal(computeOverlayMinFontPx(12, 1600, 1600, 1.6), 16);

  // 极小缩放保底 4px；脏值不产生 NaN。
  assert.equal(computeOverlayMinFontPx(2, 100, 2000, 1), 4);
  assert.equal(computeOverlayMinFontPx(0, 0, 0, 0), 10);
});
