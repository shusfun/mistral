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
