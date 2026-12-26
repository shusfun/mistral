import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  buildClearAllConfirmCopy,
  formatHitCardValue,
  formatScopeLookupText,
  formatStartClock,
} from "../src/pages/cache/model";

const webRoot = resolve(import.meta.dirname, "..");

test("WL-E4 #4: 存储查询命中单位为「次」/「lookups」，不再使用「段」/「segs」", () => {
  const zh = formatScopeLookupText(3, 22, "zh-CN");
  assert.equal(zh.text, "3 / 25 次 · 12%");
  assert.doesNotMatch(zh.text, /段/);

  const en = formatScopeLookupText(3, 22, "en");
  assert.equal(en.text, "3 / 25 lookups · 12%");
  assert.doesNotMatch(en.text, /segs/);

  const pageSrc = readFileSync(resolve(webRoot, "src/pages/CachePage.tsx"), "utf8");
  assert.match(pageSrc, /存储查询命中/, "应保留存储查询命中标题");
  assert.match(pageSrc, /次/, "表格说明应写明按查询次数计");
});

test("WL-E4 #4: 清空确认弹窗与顶卡复用同一 startedAt 并写明「命中 · 自 HH:MM 启动」", () => {
  const startedAt = "2026-12-26T09:05:00.000Z";
  const clock = formatStartClock(startedAt);
  assert.ok(clock, "示例时间应可解析出 HH:MM");

  const cardZh = formatHitCardValue(
    { ratio: 0.5, hits: 5, segments: 10, startedAt },
    "zh-CN",
  );
  const copyZh = (
    buildClearAllConfirmCopy as (
      entries: number,
      usedBytes: number,
      lang?: string | null,
      startedAt?: string | null,
    ) => ReturnType<typeof buildClearAllConfirmCopy>
  )(11, 3277, "zh-CN", startedAt);
  assert.ok(
    copyZh.message.includes(`「${cardZh.label}」`),
    `清空弹窗应包含顶卡同一标签「${cardZh.label}」，实际：${copyZh.message}`,
  );

  const cardEn = formatHitCardValue(
    { ratio: 0.5, hits: 5, segments: 10, startedAt },
    "en",
  );
  const copyEn = (
    buildClearAllConfirmCopy as (
      entries: number,
      usedBytes: number,
      lang?: string | null,
      startedAt?: string | null,
    ) => ReturnType<typeof buildClearAllConfirmCopy>
  )(11, 3277, "en", startedAt);
  assert.ok(
    copyEn.message.includes(`"${cardEn.label}"`),
    `英文清空弹窗应包含顶卡同一标签 "${cardEn.label}"，实际：${copyEn.message}`,
  );

  const pageSrc = readFileSync(resolve(webRoot, "src/pages/CachePage.tsx"), "utf8");
  assert.match(
    pageSrc,
    /buildClearAllConfirmCopy\(\s*totalEntries,\s*used,\s*lang,\s*hitSummary\.startedAt\s*\)/,
    "CachePage 应向 buildClearAllConfirmCopy 传入 hitSummary.startedAt",
  );
});

test("WL-E4 #4: 缓存详情展开行移除与表格重复的「存储查询命中」数值，范围内无「其它」", () => {
  const pageSrc = readFileSync(resolve(webRoot, "src/pages/CachePage.tsx"), "utf8");
  const expandedIdx = pageSrc.indexOf("renderExpanded=");
  assert.notEqual(expandedIdx, -1, "CachePage 应包含 renderExpanded");
  const expandedSlice = pageSrc.slice(expandedIdx, expandedIdx + 1400);
  assert.doesNotMatch(
    expandedSlice,
    /lookup\.detail/,
    "详情展开行不应重复显示表格已有的 lookup.detail 数值",
  );
  assert.doesNotMatch(
    expandedSlice,
    /Store lookup hits|存储查询命中/,
    "详情展开行不应重复显示「存储查询命中」项",
  );

  const policySrc = readFileSync(resolve(webRoot, "src/pages/cache/CachePolicySection.tsx"), "utf8");
  const settingsModelSrc = readFileSync(resolve(webRoot, "src/pages/settings/model.ts"), "utf8");
  assert.equal(policySrc.includes("其它"), false, "CachePolicySection 不应含「其它」");
  assert.equal(settingsModelSrc.includes("其它"), false, "settings/model.ts 不应含「其它」");
});

test("WL-E4 #5: 设置页「云端用量」取消孤立「…」Menu 改用带名称按钮，清理按钮使用描边变体", () => {
  const trSrc = readFileSync(resolve(webRoot, "src/pages/settings/TranslationGroup.tsx"), "utf8");
  const usageIdx = trSrc.indexOf('visibleItems.has("cloud_usage")');
  assert.notEqual(usageIdx, -1, "TranslationGroup 应渲染 cloud_usage 行");
  const usageSlice = trSrc.slice(usageIdx, usageIdx + 900);
  assert.equal(usageSlice.includes("<Menu"), false, "云端用量行只有一项操作，不应再用孤立「…」Menu");
  assert.match(usageSlice, /计数清零/, "云端用量行应直接显示「计数清零」按钮");

  const stSrc = readFileSync(resolve(webRoot, "src/pages/settings/StorageGroup.tsx"), "utf8");
  const cleanupIdx = stSrc.indexOf('visibleItems.has("unfinished_downloads")');
  assert.notEqual(cleanupIdx, -1, "StorageGroup 应渲染 unfinished_downloads 行");
  const cleanupSlice = stSrc.slice(cleanupIdx, cleanupIdx + 900);
  assert.match(
    cleanupSlice,
    /variant="secondary"/,
    "未完成的下载「清理」按钮应使用 secondary 描边变体以提升禁用态对比度",
  );
});
