import { test } from "node:test";
import assert from "node:assert/strict";
import "../src/manager-errors";
import { formatDuration } from "@shared/design-system/format";
import {
  formatStatsClientName,
  formatStatsEmptyMessage,
  formatStatsErrorLabel,
  formatStatsRate,
  formatStatsRouteName,
  sortClientStats,
  summarizeStatsWindow,
} from "../src/stats-view";
import type { ClientStatsView, StatsResponse } from "../src/types";

test("s2 stats: client and route display names align with PairingDialog", () => {
  assert.equal(formatStatsClientName({ client_type: "t3_powertools", client_id: "abc", display_name: "" }, false), "T3 PowerTools");
  assert.equal(formatStatsClientName({ client_type: "browser_extension", client_id: "ext1", display_name: "" }, false), "浏览器扩展");
  assert.equal(formatStatsClientName({ client_type: "browser_extension", client_id: "ext1", display_name: "" }, true), "Browser extension");
  assert.equal(formatStatsClientName({ client_type: "manager", client_id: "manager", display_name: "" }, false), "管理台");
  assert.equal(formatStatsClientName({ client_type: "api", client_id: "api", display_name: "" }, false), "OpenAI 兼容 API");
  assert.equal(formatStatsClientName({ client_type: "other", client_id: "other", display_name: "" }, false), "其他客户端");
  assert.equal(formatStatsClientName({ client_type: "unknown", client_id: "x", display_name: "" }, false), "未知客户端");

  assert.equal(formatStatsRouteName("local", "", false), "本地模型");
  assert.equal(formatStatsRouteName("local", "", true), "Local model");
  assert.equal(formatStatsRouteName("cache", "", false), "缓存命中");
  assert.equal(formatStatsRouteName("term", "", false), "保留原文");
  assert.equal(formatStatsRouteName("verbatim", "", false), "代码块原样");
  assert.equal(formatStatsRouteName("ch_sub2api1", "Sub2API", false), "Sub2API");
});

test("s2 stats: formatting avoids fake zero for null rates or zero latency", () => {
  assert.equal(formatStatsRate(null, false), "未知");
  assert.equal(formatStatsRate(undefined, true), "Unknown");
  assert.equal(formatStatsRate(0.954, false), "95.4%");
  assert.equal(formatStatsRate(1, false), "100%");

  assert.equal(formatDuration(0), "0 ms");
  assert.equal(formatDuration(400), "400 ms");
  assert.equal(formatDuration(1600), "1.6 秒");
});

test("s2 stats: empty state copy matches window", () => {
  assert.equal(formatStatsEmptyMessage("today", false), "今天还没有翻译请求");
  assert.equal(formatStatsEmptyMessage("1h", false), "最近 1 小时还没有翻译请求");
  assert.equal(formatStatsEmptyMessage("24h", false), "最近 24 小时还没有翻译请求");
  assert.equal(formatStatsEmptyMessage("today", true), "No translation requests today");
});

test("s2 stats: error codes translate via shared error dictionary and handle other", () => {
  const rateLimited = formatStatsErrorLabel("cloud_rate_limited", "zh-CN");
  assert.match(rateLimited, /限流/);
  const otherZh = formatStatsErrorLabel("other", "zh-CN");
  assert.equal(otherZh, "其他原因");
  const otherEn = formatStatsErrorLabel("other", "en");
  assert.equal(otherEn, "Other");
});

test("s2 stats: summarize and sort clients descending by total_segments", () => {
  const clients: ClientStatsView[] = [
    {
      client_key: "browser_extension:a",
      client_type: "browser_extension",
      client_id: "a",
      display_name: "浏览器扩展",
      total_segments: 50,
      success_count: 40,
      failure_count: 0,
      cache_hits: 10,
      term_kept: 0,
      verbatim_count: 0,
      fallback_count: 0,
      chars: 2000,
      success_rate: 1,
      cache_hit_rate: 0.2,
      p50_ms: 200,
      p95_ms: 800,
      primary_route_id: "local",
      primary_route_label: "local",
      primary_model: "hy-mt",
      errors: {},
      routes: [],
    },
    {
      client_key: "t3_powertools:b",
      client_type: "t3_powertools",
      client_id: "b",
      display_name: "T3 PowerTools",
      total_segments: 120,
      success_count: 100,
      failure_count: 5,
      cache_hits: 12,
      term_kept: 2,
      verbatim_count: 1,
      fallback_count: 3,
      chars: 8000,
      success_rate: 100 / 105,
      cache_hit_rate: 12 / 117,
      p50_ms: 400,
      p95_ms: 1600,
      primary_route_id: "ch_sub2api1",
      primary_route_label: "Sub2API",
      primary_model: "claude-haiku-5-5",
      errors: { cloud_rate_limited: 5 },
      routes: [],
    },
  ];
  const resp: StatsResponse = {
    window: "today",
    window_start: "2026-12-24T00:00:00+08:00",
    window_end: "2026-12-24T16:00:00+08:00",
    timezone: "CST",
    total_segments: 170,
    clients,
  };
  const sorted = sortClientStats(resp.clients);
  assert.equal(sorted[0].client_key, "t3_powertools:b");
  assert.equal(sorted[1].client_key, "browser_extension:a");
  const summary = summarizeStatsWindow(resp);
  assert.equal(summary.hasData, true);
  assert.equal(summary.totalSegments, 170);
  assert.equal(summary.totalFallbacks, 3);
});
