import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChannelView, RouteHealth } from "../src/llm-types";
import { formatRecentClientLabel, formatSourceKindLabel } from "../src/overview-view";
import { formatStatsClientName } from "../src/stats-view";
import type { PrimaryRoute } from "../src/types";
import { resolveOverviewHero } from "../src/pages/overview/hero-model";
import {
  computeTranslationHitRate,
  computeWindowSuccessRate,
  formatRatioOrNoData,
  isSuccessRateLow,
} from "../src/pages/overview/metrics-model";
import { formatRecentSource } from "../src/pages/overview/recent-model";

function makeChannel(overrides: Partial<ChannelView> & Pick<ChannelView, "id" | "label">): ChannelView {
  return {
    kind: "llm",
    protocol: "openai_chat",
    base_url: "https://api.example.com",
    has_key: true,
    model: "gpt-4o-mini",
    enabled: true,
    params: { temperature: 0, max_tokens: 0, disable_thinking: true },
    ...overrides,
  };
}

test("WE1: 全部正常或小样本时成功率不变色，仅大样本低成功率返回 true", () => {
  assert.equal(isSuccessRateLow({ segments: 100, successes: 100, failures: 0, cache_hits: 0 }), false);
  assert.equal(isSuccessRateLow({ segments: 5, successes: 3, failures: 2, cache_hits: 0 }), false);
  assert.equal(isSuccessRateLow({ segments: 19, successes: 0, failures: 19, cache_hits: 0 }), false);
  assert.equal(isSuccessRateLow({ segments: 20, successes: 19, failures: 1, cache_hits: 0 }), false);
  assert.equal(isSuccessRateLow({ segments: 200, successes: 170, failures: 30, cache_hits: 0 }), true);
  assert.equal(isSuccessRateLow({ segments: 20, successes: 18, failures: 2, cache_hits: 0 }), true);
  assert.equal(isSuccessRateLow(null), false);
  assert.equal(isSuccessRateLow(undefined), false);
});

test("WE1: 无渠道时 hero 文案与主按钮（中英）", () => {
  const emptyZh = resolveOverviewHero({
    routeOrder: [],
    channels: [],
    health: {},
    primaryRoute: null,
    en: false,
  });
  assert.equal(emptyZh.tone, "fault");
  assert.equal(emptyZh.title, "没有可用的翻译渠道");
  assert.equal(emptyZh.action, "add-channel");

  const emptyEn = resolveOverviewHero({
    routeOrder: [],
    channels: [],
    health: {},
    primaryRoute: { id: "", kind: "none", label: "", model: "", min_cache_tier: "" },
    en: true,
  });
  assert.equal(emptyEn.tone, "fault");
  assert.equal(emptyEn.title, "No available translation channels");
  assert.equal(emptyEn.action, "add-channel");

  const chDisabled = makeChannel({ id: "ch_dis", label: "Disabled", enabled: false });
  const allUnavailableZh = resolveOverviewHero({
    routeOrder: ["ch_dis"],
    channels: [chDisabled],
    health: { ch_dis: { state: "disabled" } },
    primaryRoute: { id: "", kind: "none", label: "", model: "", min_cache_tier: "" },
    en: false,
  });
  assert.equal(allUnavailableZh.tone, "fault");
  assert.equal(allUnavailableZh.title, "没有可用的翻译渠道");
  assert.equal(allUnavailableZh.action, "add-channel");
});

test("WE1: 正常态与降级态 hero 文案与动作", () => {
  const now = Date.parse("2026-12-26T12:00:00.000Z");
  const primary = makeChannel({ id: "ch_main", label: "OpenAI 主渠道" });
  const backup = makeChannel({ id: "ch_bak", label: "Claude 备用" });

  const okZh = resolveOverviewHero({
    routeOrder: ["ch_main", "ch_bak"],
    channels: [primary, backup],
    health: { ch_main: { state: "ok" }, ch_bak: { state: "ok" } },
    primaryRoute: {
      id: "ch_main",
      kind: "cloud",
      label: "OpenAI 主渠道",
      model: "gpt-4o-mini",
      min_cache_tier: "cloud",
    },
    now,
    en: false,
  });
  assert.equal(okZh.tone, "ok");
  assert.equal(okZh.title, "翻译正常 · 由 OpenAI 主渠道 承接");
  assert.equal(okZh.action, "open-translate");

  const degradedPrimary: PrimaryRoute = {
    id: "ch_bak",
    kind: "cloud",
    label: "Claude 备用",
    model: "claude-sonnet",
    min_cache_tier: "cloud",
  };
  const degradedHealth: Record<string, RouteHealth> = {
    ch_main: {
      state: "cooldown",
      until: "2026-12-26T12:00:40.000Z",
      failures: 5,
      last_error: "cloud_unreachable",
    },
    ch_bak: { state: "ok" },
  };
  const degZh = resolveOverviewHero({
    routeOrder: ["ch_main", "ch_bak"],
    channels: [primary, backup],
    health: degradedHealth,
    primaryRoute: degradedPrimary,
    now,
    en: false,
  });
  assert.equal(degZh.tone, "attention");
  assert.ok(degZh.title.includes("OpenAI 主渠道"), degZh.title);
  assert.ok(degZh.detail?.includes("已自动改用 Claude 备用"), degZh.detail);
  assert.ok(degZh.detail?.includes("约 40 秒后重试"), degZh.detail);
  assert.equal(degZh.action, "view-channels");

  const degEn = resolveOverviewHero({
    routeOrder: ["ch_main", "ch_bak"],
    channels: [primary, backup],
    health: degradedHealth,
    primaryRoute: degradedPrimary,
    now,
    en: true,
  });
  assert.equal(degEn.tone, "attention");
  assert.ok(degEn.title.includes("OpenAI 主渠道"), degEn.title);
  assert.ok(degEn.detail?.includes("Claude 备用"), degEn.detail);
  assert.ok(degEn.detail?.includes("40"), degEn.detail);
  assert.equal(degEn.action, "view-channels");
});

test("WE1: 命中率与成功率分母为 0 或缺失时显示「暂无」", () => {
  assert.equal(computeTranslationHitRate(undefined), null);
  assert.equal(
    computeTranslationHitRate({ started_at: "2026-12-26T08:00:00Z", segments: 0, successes: 0, failures: 0, cache_hits: 0 }),
    null,
  );
  assert.equal(formatRatioOrNoData(computeTranslationHitRate(null), "zh-CN"), "暂无");
  assert.equal(formatRatioOrNoData(computeTranslationHitRate(null), "en"), "No data");

  assert.equal(
    computeTranslationHitRate({ started_at: "2026-12-26T08:00:00Z", segments: 40, successes: 30, failures: 0, cache_hits: 10 }),
    0.25,
  );
  assert.equal(formatRatioOrNoData(0.25, "zh-CN"), "25%");

  assert.equal(computeWindowSuccessRate(undefined), null);
  assert.equal(computeWindowSuccessRate({ segments: 0, successes: 0, failures: 0, cache_hits: 0 }), null);
  assert.equal(formatRatioOrNoData(computeWindowSuccessRate({ segments: 0, successes: 0, failures: 0, cache_hits: 0 }), "zh-CN"), "暂无");
  assert.equal(computeWindowSuccessRate({ segments: 100, successes: 96, failures: 4, cache_hits: 10 }), 0.96);
  assert.equal(formatRatioOrNoData(0.96, "zh-CN"), "96%");
});

test("WE1: 来源列不重复「缓存 · 缓存」，客户端列显示「管理台」/ Manager", () => {
  const channels = [{ id: "ch_main", label: "OpenAI 主渠道" }];
  assert.equal(formatSourceKindLabel("cache", false).label, "缓存");
  assert.equal(formatSourceKindLabel("cache", true).label, "Cache");

  const cacheSrc = formatRecentSource({ source_kind: "cache", route_id: "cache", model: "" }, channels, false);
  assert.equal(cacheSrc.label, "缓存");
  assert.equal(cacheSrc.model, undefined);
  assert.ok(!cacheSrc.label.includes("缓存 · 缓存"));

  const revSrc = formatRecentSource({ source_kind: "revision", route_id: "revision", model: "" }, channels, false);
  assert.equal(revSrc.label, "人工修订");

  const modelSrc = formatRecentSource(
    { source_kind: "cloud", route_id: "ch_main", model: "gpt-4o-mini" },
    channels,
    false,
  );
  assert.equal(modelSrc.label, "OpenAI 主渠道");
  assert.equal(modelSrc.model, "gpt-4o-mini");

  assert.equal(formatRecentClientLabel({ client_type: "manager", client_label: "" }, false), "管理台");
  assert.equal(formatRecentClientLabel({ client_type: "manager", client_label: "" }, true), "Manager");
  assert.equal(formatStatsClientName({ client_type: "manager", client_id: "manager", display_name: "" }, false), "管理台");
  assert.equal(formatStatsClientName({ client_type: "manager", client_id: "manager", display_name: "" }, true), "Manager");
});
