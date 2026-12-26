import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import type { RouteRowLike } from "../src/pages/channels/channel-route";
import type { ChannelView, RouteHealth } from "../src/llm-types";
import { buildChannelHealthRows } from "../src/pages/overview/channel-health-model";
import * as recentModel from "../src/pages/overview/recent-model";
import * as statsView from "../src/stats-view";
import type { StatusResponse } from "../src/types";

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

function makeStatusData(overrides: Partial<StatusResponse> = {}): StatusResponse {
  return {
    status: { state: "stopped" },
    settings: { engine: "", model: "", auto_start: false },
    model_revision: "",
    selected_backend: "",
    deployments: [],
    operations: [],
    route_order: [],
    channels: [],
    route_health: {},
    ...overrides,
  } as StatusResponse;
}

test("WE1-R5a #1: hero fault/attention 档去掉左侧 inset 竖条，边框统一 --color-border-strong", () => {
  const css = readFileSync(resolve(webRoot, "src/pages/overview/overview.css"), "utf8");
  assert.doesNotMatch(
    css,
    /\.ov-hero\[data-tone="(?:fault|attention)"\][^{]*\{[^}]*box-shadow\s*:\s*inset/,
    "hero 不应再用 inset box-shadow 画左侧竖条",
  );
  assert.match(
    css,
    /\.ov-hero\[data-tone="attention"\][^{]*\{[^}]*border-color:\s*var\(--color-border-strong\)/,
    "attention 档边框应使用 --color-border-strong",
  );
  assert.match(
    css,
    /\.ov-hero\[data-tone="fault"\][^{]*\{[^}]*border-color:\s*var\(--color-border-strong\)/,
    "fault 档边框应使用 --color-border-strong",
  );
});

test("WE1-R5a #2: 降级态「主」徽章跟配置主渠道走，「正在承接」跟 serving 走，不读 primary_route", () => {
  const now = Date.parse("2026-12-26T16:20:00.000Z");
  const chA = makeChannel({ id: "ch_a", label: "OpenAI" });
  const chB = makeChannel({ id: "ch_b", label: "Backup" });
  const health: Record<string, RouteHealth> = {
    ch_a: {
      state: "cooldown",
      until: "2026-12-26T16:20:02.000Z",
      failures: 1,
      last_error: "cloud_unreachable",
    },
    ch_b: { state: "ok" },
  };
  const data = makeStatusData({
    route_order: ["ch_a", "ch_b"],
    channels: [chA, chB],
    route_health: health,
    // 模拟后端回退后 primary_route 已指向 Backup
    primary_route: {
      id: "ch_b",
      kind: "cloud",
      label: "Backup",
      model: "gpt-4.1-mini",
      min_cache_tier: "cloud",
    },
  });
  const routeRows: RouteRowLike[] = [
    { id: "ch_a", inRoute: true, channel: chA },
    { id: "ch_b", inRoute: true, channel: chB },
  ];
  const rows = buildChannelHealthRows({
    data,
    routeRows,
    orderLabels: { ch_a: "1", ch_b: "2" },
    health,
    ready: false,
    now,
    locale: "zh-CN",
    uiLang: "zh-CN",
    latencyMap: new Map([["ch_b", 42]]),
  });

  const rowA = rows.find((r) => r.id === "ch_a")!;
  const rowB = rows.find((r) => r.id === "ch_b")!;
  assert.equal(rowA.isPrimary, true, "ch_a 是配置主渠道，应挂「主」徽章");
  assert.equal(rowA.state, "attention");
  assert.equal(rowB.isPrimary, false, "ch_b 是备用渠道，不应挂「主」徽章");
  assert.equal(rowB.statusText, "正在承接", "ch_b 是当前承接渠道，应显示「正在承接」");
  assert.equal(rowB.state, "active");

  // 未部署的本地模型不应挂「主」徽章
  const emptyData = makeStatusData({
    route_order: ["local"],
    channels: [],
    route_health: {},
    primary_route: { id: "", kind: "none", label: "", model: "", min_cache_tier: "" },
  });
  const emptyRows = buildChannelHealthRows({
    data: emptyData,
    routeRows: [{ id: "local", inRoute: true }],
    orderLabels: { local: "–" },
    health: {},
    ready: false,
    now,
    locale: "zh-CN",
    uiLang: "zh-CN",
    latencyMap: new Map(),
  });
  assert.equal(emptyRows[0].isPrimary, false, "未部署的本地模型不应挂「主」徽章");
  assert.equal(emptyRows[0].statusText, "未部署");

  const modelSrc = readFileSync(
    resolve(webRoot, "src/pages/overview/channel-health-model.ts"),
    "utf8",
  );
  assert.doesNotMatch(modelSrc, /primary_route/, "channel-health-model 不应再读取 primary_route");
});

test("WE1-R5a #3: 备用承接用 ok 状态与新文案，汇总改「段由备用渠道承接」，错误文案「路由」改「渠道」", () => {
  const formatRecentError = (
    recentModel as { formatRecentError?: (err: unknown, uiLang: "zh-CN" | "en") => string }
  ).formatRecentError;
  assert.equal(typeof formatRecentError, "function", "recent-model.ts 应导出 formatRecentError");
  assert.equal(
    formatRecentError!("route_unavailable", "zh-CN"),
    "所选渠道当前不可用，请检查渠道状态或稍后重试。",
  );
  assert.equal(
    formatRecentError!("route_unavailable", "en"),
    "The selected channel is currently unavailable. Check channel status or try again later.",
  );
  assert.equal(
    formatRecentError!("no_available_route", "zh-CN"),
    "当前没有可用的翻译渠道，请先在「渠道」页启用并配置至少一个渠道或本地模型。",
  );

  const recentSrc = readFileSync(
    resolve(webRoot, "src/pages/overview/RecentActivitySection.tsx"),
    "utf8",
  );
  assert.match(recentSrc, /formatRecentError\(/, "RecentActivitySection 应调用 formatRecentError");
  assert.doesNotMatch(recentSrc, /已回退/, "成功的备用承接不应再显示「已回退」");
  assert.match(recentSrc, /state="ok"[\s\S]{0,120}备用承接/, "备用承接应使用 state=\"ok\" 和「备用承接」");
  assert.match(recentSrc, /Served by backup/, "英文备用承接文案应为 Served by backup");
  assert.doesNotMatch(recentSrc, /次回退/, "汇总文案不应再写「次回退」");
  assert.match(recentSrc, /段由备用渠道承接/, "汇总文案应写「N 段由备用渠道承接」");
  assert.match(
    recentSrc,
    /s\.fallback\s*&&\s*!s\.error/,
    "fallbackCount 应只计入成功的备用承接段",
  );
});

test("WE1-R5a #4: 翻译统计请求数为 0 或 p50_ms 为 0/空时耗时显示「—」", () => {
  const formatStatsLatency = (
    statsView as {
      formatStatsLatency?: (
        row: { request_count?: number; p50_ms?: number | null },
        lang: "zh-CN" | "en",
      ) => string;
    }
  ).formatStatsLatency;
  const formatStatsLatencyPair = (
    statsView as {
      formatStatsLatencyPair?: (
        row: { request_count?: number; p50_ms?: number | null; p95_ms?: number | null },
        lang: "zh-CN" | "en",
      ) => string;
    }
  ).formatStatsLatencyPair;
  assert.equal(typeof formatStatsLatency, "function", "stats-view.ts 应导出 formatStatsLatency");
  assert.equal(typeof formatStatsLatencyPair, "function", "stats-view.ts 应导出 formatStatsLatencyPair");

  assert.equal(formatStatsLatency!({ request_count: 0, p50_ms: 0 }, "zh-CN"), "—");
  assert.equal(formatStatsLatency!({ request_count: 0, p50_ms: 120 }, "zh-CN"), "—");
  assert.equal(formatStatsLatency!({ request_count: 3, p50_ms: 0 }, "zh-CN"), "—");
  assert.equal(formatStatsLatency!({ request_count: 3, p50_ms: null }, "zh-CN"), "—");
  assert.equal(formatStatsLatency!({ request_count: 3, p50_ms: undefined }, "en"), "—");
  assert.equal(formatStatsLatency!({ request_count: 3, p50_ms: Number.NaN }, "en"), "—");
  assert.equal(formatStatsLatency!({ request_count: 3, p50_ms: 120 }, "zh-CN"), "120 ms");
  assert.equal(formatStatsLatency!({ request_count: undefined, p50_ms: 120 }, "zh-CN"), "120 ms");

  assert.equal(formatStatsLatencyPair!({ request_count: 0, p50_ms: 0, p95_ms: 0 }, "zh-CN"), "—");
  assert.equal(formatStatsLatencyPair!({ request_count: 2, p50_ms: 0, p95_ms: 100 }, "zh-CN"), "—");
  assert.equal(formatStatsLatencyPair!({ request_count: 2, p50_ms: 120, p95_ms: 1600 }, "zh-CN"), "120 ms / 1.6 秒");
  assert.equal(formatStatsLatencyPair!({ request_count: 2, p50_ms: 120, p95_ms: 0 }, "en"), "120 ms / —");

  const statsCardSrc = readFileSync(resolve(webRoot, "src/components/StatsCard.tsx"), "utf8");
  assert.match(statsCardSrc, /formatStatsLatency\(/, "StatsCard 客户端列应调用 formatStatsLatency");
  assert.match(statsCardSrc, /formatStatsLatencyPair\(/, "StatsCard 渠道明细列应调用 formatStatsLatencyPair");
});

test("WE1-R5a #5/#6: 状态卡与指标栏留 var(--space-3) 间距，菜单列收窄到 40px", () => {
  const css = readFileSync(resolve(webRoot, "src/pages/overview/overview.css"), "utf8");
  assert.match(
    css,
    /\.ov-hero\s*\{[^}]*margin-bottom:\s*var\(--space-3\)/,
    ".ov-hero 与 .ov-metrics 之间应留 var(--space-3) 间距",
  );
  assert.match(
    css,
    /\.ov-page\s+\.ui-table\s+th\.ui-table-menu-col,[\s\S]*?width:\s*40px/,
    "菜单列宽度应收窄到 40px",
  );
});
