import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import * as settingsModel from "../src/pages/settings/model";

const webRoot = resolve(import.meta.dirname, "..");

type GroupOffset = { id: settingsModel.SettingsGroupId; top: number };
type PickActiveGroupFn = (
  groupTops: readonly GroupOffset[],
  scrollTop: number,
  viewportHeight: number,
  threshold: number,
  scrollHeight?: number,
) => settingsModel.SettingsGroupId | null;

// 900 宽竖排高分组数据（总高约 4200px，视口 720px）
const GROUPS_900W: GroupOffset[] = [
  { id: "general", top: 0 },
  { id: "translation", top: 680 },
  { id: "runtime", top: 1420 },
  { id: "storage", top: 2240 },
  { id: "update", top: 3060 },
  { id: "advanced", top: 3680 },
];
const SCROLL_HEIGHT_900W = 4320;
const VIEWPORT_H = 720;
const THRESHOLD = 96;

test("WL-E4 #1: pickActiveGroup 导出且在 900 宽顶部（scrollTop=0 / ≈0）恒高亮首个可见分组", () => {
  const pick = (settingsModel as Record<string, unknown>).pickActiveGroup as
    | PickActiveGroupFn
    | undefined;
  assert.equal(typeof pick, "function", "settings/model.ts 应导出 pickActiveGroup");

  assert.equal(pick!(GROUPS_900W, 0, VIEWPORT_H, THRESHOLD, SCROLL_HEIGHT_900W), "general");
  assert.equal(pick!(GROUPS_900W, 1, VIEWPORT_H, THRESHOLD, SCROLL_HEIGHT_900W), "general");
  assert.equal(pick!(GROUPS_900W, 0, VIEWPORT_H, THRESHOLD), "general");

  // 即使整页都在视口内（scrollHeight <= viewportHeight），停在顶部也必须高亮第一组而非最后一组
  const shortGroups: GroupOffset[] = [
    { id: "general", top: 0 },
    { id: "advanced", top: 240 },
  ];
  assert.equal(pick!(shortGroups, 0, 900, 96, 500), "general");
});

test("WL-E4 #1: pickActiveGroup 按阈值与底部规则切换分组，且处理搜索过滤与空列表", () => {
  const pick = (settingsModel as Record<string, unknown>).pickActiveGroup as
    | PickActiveGroupFn
    | undefined;
  assert.equal(typeof pick, "function", "settings/model.ts 应导出 pickActiveGroup");

  // 滚过 translation 顶部阈值后高亮 translation
  assert.equal(pick!(GROUPS_900W, 583, VIEWPORT_H, THRESHOLD, SCROLL_HEIGHT_900W), "general");
  assert.equal(pick!(GROUPS_900W, 584, VIEWPORT_H, THRESHOLD, SCROLL_HEIGHT_900W), "translation");

  // 滚到中间 runtime 区域
  assert.equal(pick!(GROUPS_900W, 1500, VIEWPORT_H, THRESHOLD, SCROLL_HEIGHT_900W), "runtime");

  // 滚到底部（最后一组 top 大于 scrollTop + threshold 时仍应高亮最后一组）
  const atBottom = SCROLL_HEIGHT_900W - VIEWPORT_H;
  assert.equal(pick!(GROUPS_900W, atBottom, VIEWPORT_H, THRESHOLD, SCROLL_HEIGHT_900W), "advanced");
  assert.equal(pick!(GROUPS_900W, atBottom - 1, VIEWPORT_H, THRESHOLD, SCROLL_HEIGHT_900W), "advanced");

  // 过滤后仅剩部分分组：顶部恒为第一个可见分组
  const filtered: GroupOffset[] = [
    { id: "storage", top: 0 },
    { id: "advanced", top: 520 },
  ];
  assert.equal(pick!(filtered, 0, VIEWPORT_H, THRESHOLD, 1100), "storage");
  assert.equal(pick!(filtered, 450, VIEWPORT_H, THRESHOLD, 1100), "advanced");

  // 空列表返回 null
  assert.equal(pick!([], 0, VIEWPORT_H, THRESHOLD, 0), null);
});

test("WL-E4 #1: SettingsPage 接入 scroll-spy 监听 .mg-main-scroll 并调用 pickActiveGroup", () => {
  const src = readFileSync(resolve(webRoot, "src/pages/SettingsPage.tsx"), "utf8");
  assert.match(src, /pickActiveGroup\(/, "SettingsPage 应调用 pickActiveGroup");
  assert.match(
    src,
    /addEventListener\(\s*["']scroll["']/,
    "SettingsPage 应监听滚动容器的 scroll 事件以同步高亮分组",
  );
  assert.match(
    src,
    /removeEventListener\(\s*["']scroll["']/,
    "SettingsPage 应在卸载或切换时清理 scroll 监听",
  );
});
