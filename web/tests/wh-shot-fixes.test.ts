// WH 截图走查回修：总览停用渠道不重复写「已停用」、序号缺失用「—」；OCR 无包失败不提示「稍后重试」。
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChannelView } from "../src/llm-types";
import { formatOcrFailureMessage } from "../src/operation-labels";
import { computeRouteMetrics } from "../src/pages/channels/channel-route";
import { buildChannelHealthRows } from "../src/pages/overview/channel-health-model";
import type { StatusResponse } from "../src/types";

const ch = (id: string, enabled: boolean): ChannelView => ({
  id,
  label: id,
  kind: "llm",
  protocol: "auto",
  base_url: "https://api.example.com",
  has_key: true,
  model: "gpt-4.1-mini",
  enabled,
  params: { temperature: 0, max_tokens: 0, disable_thinking: true },
});

test("WH 回修：停用渠道状态只写一次「已停用」，序号缺失为「—」", () => {
  const channels = [ch("a", false), ch("b", false)];
  const data = {
    status: { state: "stopped" },
    settings: { engine: "", model: "", auto_start: false },
    deployments: [],
    operations: [],
    route_order: ["a", "b"],
    channels,
    route_health: {},
    primary_route: { id: "", kind: "none", label: "", model: "", min_cache_tier: "" },
  } as unknown as StatusResponse;
  const rows = buildChannelHealthRows({
    data,
    routeRows: channels.map((c) => ({ id: c.id, inRoute: true, channel: c })),
    orderLabels: {},
    health: {},
    ready: false,
    now: Date.now(),
    locale: "zh-CN",
    uiLang: "zh-CN",
  });
  for (const r of rows) {
    const shown = [r.statusText, r.detail].filter(Boolean);
    assert.equal(shown.filter((t) => t === "已停用").length, 1, `${r.id} 状态应只出现一次「已停用」：${shown.join(" | ")}`);
    assert.equal(r.orderLabel, "—");
  }
});

test("WH 回修：OCR 官方源无包时不说「稍后重试」，指向换镜像与运行日志", () => {
  const zh = formatOcrFailureMessage("supplement_repository_required", "zh-CN");
  assert.doesNotMatch(zh, /稍后重试|CPU/);
  assert.match(zh, /换下载镜像/);
  assert.match(zh, /运行日志/);
});

test("WH 回修：渠道序号未参与路由时为「—」", () => {
  const m = computeRouteMetrics([
    { id: "a", inRoute: true, channel: ch("a", true) },
    { id: "b", inRoute: true, channel: ch("b", false) },
  ] as never);
  assert.equal(m.orderLabels.a, "1");
  assert.equal(m.orderLabels.b, "—");
});

test("WH 审核 A 回修：图标侧栏有渠道告警时只留一个状态点", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const root = resolve(import.meta.dirname, "..");
  const css = readFileSync(resolve(root, "src/ui/shell.css"), "utf8");
  assert.match(css, /\.mg-sidebar\[data-rail="true"\]\[data-route-alert\] \.mg-sidebar-head \.ui-status\s*\{\s*display:\s*none;/);
  const tsx = readFileSync(resolve(root, "src/app/AppSidebar.tsx"), "utf8");
  assert.match(tsx, /data-route-alert=\{routeAlert \? routeAlert\.tone : undefined\}/);
});

test("WH 审核 A 回修：渠道冷却倒计时中文写「N 秒」", async () => {
  const { deriveChannelStatus } = await import("../src/pages/channels/channel-route");
  const now = Date.parse("2026-12-27T00:00:00Z");
  const s = deriveChannelStatus({
    channel: ch("a", true),
    inRoute: true,
    health: { state: "cooldown", until: new Date(now + 29_000).toISOString() } as never,
    now,
    en: false,
  });
  assert.equal(s.text, "冷却中 29 秒");
});

test("WH 审核 B 回修：重置确认按「将被重置 / 会保留」分组逐条列出，不露内部字段名", async () => {
  const { buildResetConfirmSections, SETTINGS_RESET_FIELDS } = await import("../src/pages/settings/model");
  const [reset, keep] = buildResetConfirmSections({ pluginMode: false, lang: "zh-CN" });
  assert.equal(reset.title, "将被重置");
  assert.equal(keep.title, "会保留");
  assert.equal(reset.items.length, SETTINGS_RESET_FIELDS.length);
  assert.ok(keep.items.includes("翻译缓存数据"));
  const all = [...reset.items, ...keep.items].join("|");
  assert.doesNotMatch(all, /更新纪元|已见最高版本|模型引用|运行时引用/);
  const plugin = buildResetConfirmSections({ pluginMode: true, lang: "zh-CN" })[0];
  assert.equal(plugin.items.includes("开机静默启动"), false);
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const dc = readFileSync(resolve(import.meta.dirname, "../src/ui/danger-confirm.tsx"), "utf8");
  assert.match(dc, /ui-danger-confirm-section-title/);
});

test("WH 补拍回修：任务说明单元格允许折行，不把任务表撑出横向滚动", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const css = readFileSync(resolve(import.meta.dirname, "../src/styles.css"), "utf8");
  assert.match(css, /\.tl-task-cell\s*\{[^}]*white-space:\s*normal;/);
});
