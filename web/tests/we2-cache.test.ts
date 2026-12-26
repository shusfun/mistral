import assert from "node:assert/strict";
import test from "node:test";
import {
  buildClearAllConfirmCopy,
  buildClearRowTarget,
  formatCacheBytes,
  formatHitCardValue,
  formatScopeLookupText,
  formatStartClock,
  formatUsagePercentLabel,
  usageMeterStyle,
} from "../src/pages/cache/model";

const MiB = 1024 * 1024;

test("we2-cache: formatCacheBytes 去掉 .00 / .0 尾零", () => {
  assert.equal(formatCacheBytes(512 * MiB, "zh-CN"), "512 MiB");
  assert.equal(formatCacheBytes(512 * MiB, "en"), "512 MiB");
  assert.equal(formatCacheBytes(0, "zh-CN"), "0 B");
  assert.equal(formatCacheBytes(3277, "zh-CN"), "3.2 KiB");
  assert.equal(formatCacheBytes(2 * 1024 * MiB, "zh-CN"), "2 GiB");
  assert.equal(formatCacheBytes(null, "zh-CN"), "未知");
  assert.equal(formatCacheBytes(undefined, "en"), "Unknown");
});

test("we2-cache: 占比 <0.1% 文案与进度条最小宽度 2px", () => {
  assert.equal(formatUsagePercentLabel(3277, 512 * MiB, "zh-CN"), "不到 0.1%");
  assert.equal(formatUsagePercentLabel(3277, 512 * MiB, "en"), "less than 0.1%");
  assert.equal(formatUsagePercentLabel(0, 512 * MiB, "zh-CN"), "0%");
  assert.equal(formatUsagePercentLabel(100, 0, "zh-CN"), "无上限");
  assert.equal(formatUsagePercentLabel(128 * MiB, 512 * MiB, "zh-CN"), "25%");

  assert.deepEqual(usageMeterStyle(0, 512 * MiB), { width: "0%" });
  const tinyStyle = usageMeterStyle(3277, 512 * MiB);
  assert.equal(tinyStyle.minWidth, "2px");
  assert.equal(tinyStyle.width, "0.00%");
});

test("we2-cache: 清空确认文案含段数、大小、「不可恢复」、「词库」", () => {
  const copy = buildClearAllConfirmCopy(11, 3277, "zh-CN");
  assert.equal(copy.title, "清空全部缓存");
  assert.equal(copy.count, 11);
  assert.equal(copy.footprint, "3.2 KiB");
  assert.match(copy.message, /11\s*段/);
  assert.match(copy.message, /3\.2 KiB/);
  assert.match(copy.message, /不可恢复/);
  assert.match(copy.message, /词库/);
  assert.match(copy.message, /人工修订/);
  assert.match(copy.message, /归零/);

  const rowTarget = buildClearRowTarget("OpenAI 主渠道", "gpt-4o-mini", "gpt-4o-mini", 11, "zh-CN");
  assert.equal(rowTarget, "OpenAI 主渠道 · gpt-4o-mini（11 段）");
});

test("we2-cache: 表格存储查询命中与指标卡文案", () => {
  const lookup = formatScopeLookupText(3, 22, "zh-CN");
  assert.equal(lookup.text, "3 / 25 段 · 12%");
  assert.equal(lookup.detail, "3 / 25 · 12%");
  assert.equal(lookup.title, "按存储查询计：命中 3 / 查询 25");

  const emptyLookup = formatScopeLookupText(0, 0, "zh-CN");
  assert.equal(emptyLookup.ratio, null);
  assert.equal(emptyLookup.text, "暂无查询");
  assert.doesNotMatch(emptyLookup.text, /0%/);

  const startedAt = "2026-12-26T09:05:00.000Z";
  const clock = formatStartClock(startedAt);
  assert.match(clock ?? "", /^\d{2}:\d{2}$/);
  const card = formatHitCardValue(
    { ratio: 436 / 1284, hits: 436, segments: 1284, startedAt },
    "zh-CN",
  );
  assert.equal(card.label, `命中 · 自 ${clock} 启动`);
  assert.equal(card.value, "34%");
  assert.equal(card.subtitle, "436 / 1,284 段");

  const emptyCard = formatHitCardValue(
    { ratio: null, hits: 0, segments: 0, startedAt: null },
    "zh-CN",
  );
  assert.equal(emptyCard.value, "暂无");
  assert.doesNotMatch(emptyCard.value, /0%/);
});
