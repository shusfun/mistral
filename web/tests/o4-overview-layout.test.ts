import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  RECENT_COLLAPSED_STORAGE_KEY,
  classifyRouteIssue,
  formatCacheHitRate,
  formatLatencyValue,
  formatLiveSyncLabel,
  formatMergedInflightText,
  formatRecentClientLabel,
  formatRouteRepairTarget,
  formatSourceKindLabel,
  formatThrottleText,
  hasActiveRouteCooldown,
  readRecentCollapsed,
  resolveOverviewMode,
  selectOverviewRouteRows,
  writeRecentCollapsed,
} from "../src/overview-view";
import { formatStatsRate, formatStatsRouteName } from "../src/stats-view";
import type { PrimaryRoute } from "../src/types";

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

test("O4: 模式判定只看 primary_route.kind，不猜 route_order", () => {
  const cloud: PrimaryRoute = {
    id: "ch_a",
    kind: "cloud",
    label: "Channel A",
    model: "model-x",
    min_cache_tier: "cloud",
  };
  const local: PrimaryRoute = {
    id: "local",
    kind: "local",
    label: "Local model",
    model: "local-q4",
    min_cache_tier: "",
  };
  const none: PrimaryRoute = {
    id: "",
    kind: "none",
    label: "",
    model: "",
    min_cache_tier: "",
  };

  assert.equal(resolveOverviewMode(cloud), "cloud");
  assert.equal(resolveOverviewMode(local), "local");
  assert.equal(resolveOverviewMode(none), "none");
  assert.equal(resolveOverviewMode(null), "none");
  assert.equal(resolveOverviewMode(undefined), "none");
});

test("O4: 路由表最多显示 5 条，但红/黄异常路由即使排第 6 及以后也必须露出", () => {
  const rows = [
    { id: "r1", issueLevel: "none" as const },
    { id: "r2", issueLevel: "none" as const },
    { id: "r3", issueLevel: "none" as const },
    { id: "r4", issueLevel: "none" as const },
    { id: "r5", issueLevel: "none" as const },
    { id: "r6-normal", issueLevel: "none" as const },
    { id: "r7-cooldown", issueLevel: "warn" as const },
    { id: "r8-normal", issueLevel: "none" as const },
    { id: "r9-failed", issueLevel: "error" as const },
  ];

  const res = selectOverviewRouteRows(rows, 5);
  assert.deepEqual(
    res.visible.map((r) => r.id),
    ["r1", "r2", "r3", "r4", "r5", "r7-cooldown", "r9-failed"],
  );
  assert.deepEqual(
    res.hidden.map((r) => r.id),
    ["r6-normal", "r8-normal"],
  );
  assert.equal(res.hiddenCount, 2);

  // 并发降档（limit_cooldown_until 在未来）归类为黄色 warn，也必须露出
  const now = Date.parse("2026-12-24T12:00:00.000Z");
  assert.equal(
    classifyRouteIssue(
      {
        tone: "ok",
        participating: true,
        health: {
          state: "ok",
          limit_cooldown_until: "2026-12-24T12:00:30.000Z",
        },
      },
      now,
    ),
    "warn",
  );
  assert.equal(
    classifyRouteIssue(
      {
        tone: "error",
        participating: true,
        health: { state: "failed" },
      },
      now,
    ),
    "error",
  );
  assert.equal(
    classifyRouteIssue(
      {
        tone: "off",
        participating: false,
        health: { state: "disabled" },
      },
      now,
    ),
    "none",
  );
});

test("O4: 冷却倒计时仅在存在未过期冷却或并发降档时启用", () => {
  const now = Date.parse("2026-12-24T12:00:00.000Z");
  assert.equal(
    hasActiveRouteCooldown({
      localState: "stopped",
      health: { ch_a: { state: "ok" } },
      now,
    }),
    false,
  );
  assert.equal(
    hasActiveRouteCooldown({
      localState: "stopped",
      health: {
        ch_a: { state: "cooldown", until: "2026-12-24T11:59:59.000Z" },
      },
      now,
    }),
    false,
  );
  assert.equal(
    hasActiveRouteCooldown({
      localState: "stopped",
      health: {
        ch_a: { state: "cooldown", until: "2026-12-24T12:00:15.000Z" },
      },
      now,
    }),
    true,
  );
  assert.equal(
    hasActiveRouteCooldown({
      localState: "stopped",
      health: {
        ch_a: { state: "ok", limit_cooldown_until: "2026-12-24T12:00:45.000Z" },
      },
      now,
    }),
    true,
  );
  assert.equal(
    hasActiveRouteCooldown({
      localState: "cooldown",
      localCooldownUntil: "2026-12-24T12:00:10.000Z",
      health: {},
      now,
    }),
    true,
  );
});

test("O4: 未知值或分母为 0 显示「未知」而不显示 0%", () => {
  assert.equal(formatCacheHitRate(null, false), "未知");
  assert.equal(formatCacheHitRate(undefined, true), "Unknown");
  assert.equal(formatCacheHitRate({ lookups: 0, hits: 0 }, false), "未知");
  assert.equal(formatCacheHitRate({ lookups: 0, hits: 0 }, true), "Unknown");
  assert.equal(formatCacheHitRate({ lookups: 100, hits: 42 }, false), "42.0%");
  assert.equal(formatCacheHitRate({ lookups: 100, hits: 100 }, false), "100%");
  assert.equal(formatCacheHitRate({ lookups: 100, hits: 0 }, false), "0%");

  assert.equal(formatLatencyValue(null, false), "未知");
  assert.equal(formatLatencyValue(0, false), "未知");
  assert.equal(formatLatencyValue(0, true), "Unknown");
  assert.equal(formatLatencyValue(680, false), "680 ms");
  assert.equal(formatLatencyValue(1400, false), "1.4 s");

  assert.equal(formatStatsRate(null, false), "未知");
  assert.equal(formatStatsRate(undefined, true), "Unknown");
});

test("O4: 「最近活动」默认展开并持久化收起状态", () => {
  const storage = makeMemoryStorage();
  assert.equal(readRecentCollapsed(storage), false);
  writeRecentCollapsed(true, storage);
  assert.equal(storage.getItem(RECENT_COLLAPSED_STORAGE_KEY), "1");
  assert.equal(readRecentCollapsed(storage), true);
  writeRecentCollapsed(false, storage);
  assert.equal(storage.getItem(RECENT_COLLAPSED_STORAGE_KEY), "0");
  assert.equal(readRecentCollapsed(storage), false);

  const brokenStorage = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("quota");
    },
  };
  assert.equal(readRecentCollapsed(brokenStorage), false);
  assert.doesNotThrow(() => writeRecentCollapsed(true, brokenStorage));
});

test("O4: 实时标签不带 stats_version 数字，旧术语全部替换为新文案", () => {
  const liveOnZh = formatLiveSyncLabel(true, false);
  const liveOffZh = formatLiveSyncLabel(false, false);
  const liveOnEn = formatLiveSyncLabel(true, true);
  const liveOffEn = formatLiveSyncLabel(false, true);

  assert.deepEqual(liveOnZh, { tone: "ok", text: "实时" });
  assert.deepEqual(liveOffZh, { tone: "off", text: "已断开" });
  assert.deepEqual(liveOnEn, { tone: "ok", text: "Live" });
  assert.deepEqual(liveOffEn, { tone: "off", text: "Disconnected" });
  assert.doesNotMatch(liveOnZh.text, /v\d+/i);
  assert.doesNotMatch(liveOffZh.text, /v\d+/i);

  assert.equal(formatMergedInflightText(2, false), "同段合并 2");
  assert.equal(formatMergedInflightText(2, true), "Merged 2");

  const now = Date.parse("2026-12-24T12:00:00.000Z");
  assert.equal(formatThrottleText("2026-12-24T12:00:42.000Z", now, false), "并发降档 42 秒");
  assert.equal(formatThrottleText("2026-12-24T12:00:42.000Z", now, true), "Throttled 42s");
  assert.equal(formatThrottleText("2026-12-24T11:59:00.000Z", now, false), "");

  assert.equal(formatSourceKindLabel("cache-template", false).label, "缓存（模板）");
  assert.equal(formatSourceKindLabel("cache-template", true).label, "Cache (template)");
  assert.equal(formatSourceKindLabel("term", false).label, "保留原文");
  assert.equal(formatSourceKindLabel("term", true).label, "Kept original");

  assert.equal(formatStatsRouteName("term", "", false), "保留原文");
  assert.equal(formatStatsRouteName("term", "", true), "Kept original");
  assert.equal(formatStatsRouteName("cache-template", "", false), "缓存（模板）");
  assert.equal(formatStatsRouteName("cache-template", "", true), "Cache (template)");

  assert.equal(formatRecentClientLabel({ client_type: "t3pt", client_label: "" }, false), "T3 PowerTools");
  assert.equal(formatRecentClientLabel({ client_type: "extension", client_label: "extension" }, false), "轻译扩展");
  assert.equal(formatRecentClientLabel({ client_type: "manager", client_label: "" }, true), "Manager");
  assert.equal(formatRecentClientLabel({ client_type: "extension", client_label: "Chrome" }, false), "Chrome");

  assert.deepEqual(formatRouteRepairTarget("ch_c", true), { route: "channels", subPath: "edit:ch_c" });
  assert.deepEqual(formatRouteRepairTarget("local", false), { route: "local-models", subPath: "models" });
  assert.deepEqual(formatRouteRepairTarget("local", true), { route: "local-models", subPath: "instances" });

  // 源码静态护栏：概览与统计文件里不得出现被替换的旧词或内部说明
  const root = resolve(import.meta.dirname, "..");
  const files = [
    "src/pages/OverviewPage.tsx",
    "src/pages/overview/HeroSection.tsx",
    "src/pages/overview/MetricsStrip.tsx",
    "src/pages/overview/ChannelHealthSection.tsx",
    "src/pages/overview/RecentActivitySection.tsx",
    "src/pages/overview/hero-model.ts",
    "src/pages/overview/metrics-model.ts",
    "src/pages/overview/recent-model.ts",
    "src/pages/overview/overview.css",
    "src/components/StatsCard.tsx",
    "src/overview-view.ts",
    "src/stats-view.ts",
  ];
  const banned = [
    "全局去重",
    "退避",
    "模板缓存",
    "模板层",
    "术语原样",
    "内存计数只读",
    "连续成功",
    "global dedup",
    "Term kept",
    "Success streak",
  ];
  for (const rel of files) {
    const content = readFileSync(resolve(root, rel), "utf8");
    for (const word of banned) {
      assert.equal(content.includes(word), false, `${rel} 不应包含旧词「${word}」`);
    }
    assert.doesNotMatch(content, /v\$\{[^}]*stats_version|v\$\{[^}]*effectiveVersion|v\$\{[^}]*statsVersion/, `${rel} 不应渲染 stats_version 版本号`);
  }

  const overviewOnlyFiles = [
    "src/pages/OverviewPage.tsx",
    "src/pages/overview/HeroSection.tsx",
    "src/pages/overview/MetricsStrip.tsx",
    "src/pages/overview/ChannelHealthSection.tsx",
    "src/pages/overview/RecentActivitySection.tsx",
    "src/pages/overview/hero-model.ts",
    "src/pages/overview/metrics-model.ts",
    "src/pages/overview/recent-model.ts",
    "src/pages/overview/overview.css",
    "src/components/StatsCard.tsx",
  ];
  const overviewBanned = [
    { label: "p50", re: /\bp50\b(?!_ms)/i },
    { label: "1m", re: /(?<![A-Za-z0-9_])1m(?![A-Za-z0-9_])/ },
    { label: "半开", re: /半开/ },
    { label: "工作台", re: /工作台/ },
    { label: "store_cache", re: /\bstore_cache\b/ },
  ];
  for (const rel of overviewOnlyFiles) {
    const content = readFileSync(resolve(root, rel), "utf8");
    for (const rule of overviewBanned) {
      assert.equal(rule.re.test(content), false, `${rel} 不应包含禁用词「${rule.label}」`);
    }
  }
});
