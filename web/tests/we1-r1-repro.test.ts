import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { formatRelative } from "@shared/design-system/format";
import { humanizeChannelKind } from "../src/format";
import type { ChannelView } from "../src/llm-types";
import { resolveOverviewHero } from "../src/pages/overview/hero-model";
import * as recentModel from "../src/pages/overview/recent-model";
import { formatRecentSource } from "../src/pages/overview/recent-model";
import { formatStatsRouteName } from "../src/stats-view";
import type { PrimaryRoute } from "../src/types";

const webRoot = resolve(import.meta.dirname, "..");

function makeChannel(
  overrides: Partial<ChannelView> & Pick<ChannelView, "id" | "label">,
): ChannelView {
  return {
    kind: "llm",
    protocol: "auto",
    base_url: "https://api.example.com",
    has_key: true,
    model: "gpt-4.1-mini",
    enabled: true,
    params: { temperature: 0, max_tokens: 0, disable_thinking: true },
    ...overrides,
  };
}

test("WE1-R1 #1: primary_route 仍指向第一渠道但 health 为 cooldown/half_open/failed/无key 时判降级，承接者取 routeOrder 首个 ok 路由", () => {
  const now = Date.parse("2026-12-26T15:50:00.000Z");
  const openAI = makeChannel({ id: "ch_d59bbd6b", label: "OpenAI" });
  const backup = makeChannel({ id: "ch_1774992e", label: "Backup" });
  const stalePrimary: PrimaryRoute = {
    id: "ch_d59bbd6b",
    kind: "cloud",
    label: "OpenAI",
    model: "gpt-4.1-mini",
    min_cache_tier: "cloud",
  };

  // cooldown (+40s)
  const cooldownHero = resolveOverviewHero({
    routeOrder: ["ch_d59bbd6b", "ch_1774992e", "local"],
    channels: [openAI, backup],
    health: {
      ch_d59bbd6b: { state: "cooldown", until: "2026-12-26T15:50:40.000Z", failures: 3 },
      ch_1774992e: { state: "ok" },
      local: { state: "disabled" },
    },
    primaryRoute: stalePrimary,
    now,
    en: false,
  });
  assert.equal(cooldownHero.tone, "attention");
  assert.equal(cooldownHero.title, "翻译正常，但主渠道 OpenAI 连接失败");
  assert.ok(cooldownHero.detail?.includes("Backup"), cooldownHero.detail);
  assert.ok(cooldownHero.detail?.includes("40 秒"), cooldownHero.detail);
  assert.equal(cooldownHero.action, "view-channels");

  // half_open
  const halfOpenHero = resolveOverviewHero({
    routeOrder: ["ch_d59bbd6b", "ch_1774992e", "local"],
    channels: [openAI, backup],
    health: {
      ch_d59bbd6b: { state: "half_open", probing: false, failures: 3 },
      ch_1774992e: { state: "ok" },
      local: { state: "disabled" },
    },
    primaryRoute: stalePrimary,
    now,
    en: false,
  });
  assert.equal(halfOpenHero.tone, "attention");
  assert.equal(halfOpenHero.title, "翻译正常，但主渠道 OpenAI 连接失败");
  assert.ok(halfOpenHero.detail?.includes("Backup"), halfOpenHero.detail);
  assert.ok(halfOpenHero.detail?.includes("等待试探恢复"), halfOpenHero.detail);
  assert.equal(halfOpenHero.action, "view-channels");

  // failed
  const failedHero = resolveOverviewHero({
    routeOrder: ["ch_d59bbd6b", "ch_1774992e"],
    channels: [openAI, backup],
    health: {
      ch_d59bbd6b: { state: "failed" },
      ch_1774992e: { state: "ok" },
    },
    primaryRoute: stalePrimary,
    now,
    en: false,
  });
  assert.equal(failedHero.tone, "attention");
  assert.ok(failedHero.detail?.includes("Backup"), failedHero.detail);
  assert.equal(failedHero.action, "view-channels");

  // 第一渠道无 key，后面有本地模型在跑（state === "ok"）
  const noKeyHero = resolveOverviewHero({
    routeOrder: ["ch_d59bbd6b", "local"],
    channels: [makeChannel({ id: "ch_d59bbd6b", label: "OpenAI", has_key: false })],
    health: {
      ch_d59bbd6b: { state: "ok" },
      local: { state: "ok" },
    },
    primaryRoute: stalePrimary,
    now,
    en: false,
  });
  assert.equal(noKeyHero.tone, "attention");
  assert.ok(noKeyHero.detail?.includes("本地模型"), noKeyHero.detail);
  assert.equal(noKeyHero.action, "view-channels");

  // 正常态同样取 routeOrder 中第一个 ok 路由的 label，不取 primary_route.label
  const okHero = resolveOverviewHero({
    routeOrder: ["ch_d59bbd6b", "ch_1774992e"],
    channels: [openAI, backup],
    health: {
      ch_d59bbd6b: { state: "ok" },
      ch_1774992e: { state: "ok" },
    },
    primaryRoute: { ...stalePrimary, label: "StaleLabel" },
    now,
    en: false,
  });
  assert.equal(okHero.tone, "ok");
  assert.equal(okHero.title, "翻译正常 · 由 OpenAI 承接");
});

test("WE1-R1 #2: 渠道健康表类型列按 ch.kind 人话化，不输出原始协议 auto", () => {
  const autoCh = makeChannel({ id: "ch_1", label: "OpenAI", kind: "llm", protocol: "auto" });
  const deeplCh = makeChannel({ id: "ch_2", label: "DeepL", kind: "deepl", protocol: "deepl" });
  const src = readFileSync(resolve(webRoot, "src/pages/overview/ChannelHealthSection.tsx"), "utf8");
  // 验证 kindLabel 不再用 ch.protocol
  assert.doesNotMatch(
    src,
    /kindLabel:\s*humanizeChannelKind\([^)]*protocol/,
    "ChannelHealthSection 的 kindLabel 不应读取 ch.protocol",
  );
  // 验证 humanizeChannelKind 按 kind 输出人话且非 auto
  assert.equal(humanizeChannelKind(autoCh.kind, "zh-CN"), "云端");
  assert.notEqual(humanizeChannelKind(autoCh.kind, "zh-CN"), "auto");
  assert.equal(humanizeChannelKind(deeplCh.kind, "zh-CN"), "DeepL");
});

test("WE1-R1 #3: clampRelativeNow 防止未来时间出现「N 分钟后」，并刷新 now", () => {
  const fn = (recentModel as { clampRelativeNow?: (now: number, ts: string | number | Date | null | undefined) => number }).clampRelativeNow;
  assert.equal(typeof fn, "function", "recent-model.ts 应导出 clampRelativeNow");

  const baseNow = Date.parse("2026-12-26T15:50:00.000Z");
  const futureTs = "2026-12-26T15:53:00.000Z";
  const pastTs = "2026-12-26T15:48:00.000Z";

  assert.equal(fn!(baseNow, futureTs), Date.parse(futureTs));
  assert.equal(formatRelative(futureTs, "zh-CN", fn!(baseNow, futureTs)), "刚刚");
  assert.equal(formatRelative(futureTs, "en", fn!(baseNow, futureTs)), "Just now");
  assert.equal(fn!(baseNow, pastTs), baseNow);
  assert.equal(formatRelative(pastTs, "zh-CN", fn!(baseNow, pastTs)), "2 分钟前");
  assert.equal(fn!(baseNow, ""), baseNow);
  assert.equal(fn!(baseNow, "not-a-date"), baseNow);

  const overviewSrc = readFileSync(resolve(webRoot, "src/pages/OverviewPage.tsx"), "utf8");
  assert.match(overviewSrc, /30[_]?000/, "OverviewPage 应每 30 秒刷新 now");
  const recentSrc = readFileSync(resolve(webRoot, "src/pages/overview/RecentActivitySection.tsx"), "utf8");
  assert.match(recentSrc, /clampRelativeNow/, "RecentActivitySection 应使用 clampRelativeNow");
});

test("WE1-R1 #4: 已删除渠道在最近活动和翻译统计中显示「已删除的渠道」/ Deleted channel，ID 仅进 title", () => {
  const deletedRecentZh = formatRecentSource(
    { source_kind: "cloud", route_id: "ch_1774992e", model: "gpt-4.1-mini" },
    [],
    false,
  );
  assert.equal(deletedRecentZh.label, "已删除的渠道");
  assert.equal(deletedRecentZh.model, "gpt-4.1-mini");
  assert.equal((deletedRecentZh as { title?: string }).title, "ch_1774992e");

  const deletedRecentEn = formatRecentSource(
    { source_kind: "cloud", route_id: "ch_1774992e", model: "gpt-4.1-mini" },
    [],
    true,
  );
  assert.equal(deletedRecentEn.label, "Deleted channel");
  assert.equal((deletedRecentEn as { title?: string }).title, "ch_1774992e");

  const localRecent = formatRecentSource(
    { source_kind: "local", route_id: "local", model: "hy-mt" },
    [],
    false,
  );
  assert.equal(localRecent.label, "本地模型");

  // formatStatsRouteName 传入 channels 时，未命中返回「已删除的渠道」/ Deleted channel；不传时保持旧行为
  assert.equal(formatStatsRouteName("ch_d59bbd6b", "ch_d59bbd6b", false, []), "已删除的渠道");
  assert.equal(formatStatsRouteName("ch_d59bbd6b", "OldName", true, []), "Deleted channel");
  assert.equal(formatStatsRouteName("ch_d59bbd6b", "OldName", false, [{ id: "ch_d59bbd6b", label: "OpenAI" }]), "OpenAI");
  assert.equal(formatStatsRouteName("local", "", false, []), "本地模型");
  assert.equal(formatStatsRouteName("local", "", true, []), "Local model");
  assert.equal(formatStatsRouteName("ch_d59bbd6b", "LegacyLabel", false), "LegacyLabel");
  assert.equal(formatStatsRouteName("ch_d59bbd6b", "", false), "ch_d59bbd6b");
});

test("WE1-R1 #5/#6/#7: 菜单列不截断、hero 状态字仅读屏、900 宽翻译输入框至少 200px", () => {
  const overviewCss = readFileSync(resolve(webRoot, "src/pages/overview/overview.css"), "utf8");
  assert.match(overviewCss, /\.ui-table-menu-col[\s\S]*overflow:\s*visible/, "菜单列应允许溢出不裁切");
  assert.match(overviewCss, /\.ui-table-menu-col[\s\S]*text-overflow:\s*clip/, "菜单列应禁用 ellipsis");

  const heroSrc = readFileSync(resolve(webRoot, "src/pages/overview/HeroSection.tsx"), "utf8");
  assert.match(heroSrc, /ui-sr-only/, "HeroSection 的状态文字应仅给读屏");

  const translateCss = readFileSync(resolve(webRoot, "src/pages/translate/translate.css"), "utf8");
  const mediaMatch = translateCss.match(/@media\s*\(max-width:\s*900px\)\s*\{([\s\S]*)\}\s*$/);
  assert.ok(mediaMatch, "translate.css 应有 @media (max-width: 900px) 规则");
  assert.match(
    mediaMatch![1],
    /\.mg-studio-textarea\s*\{[^}]*min-height:\s*200px/,
    "900px 断点下 .mg-studio-textarea 本身应设 min-height: 200px",
  );
});
