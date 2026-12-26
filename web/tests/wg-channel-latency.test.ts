import assert from "node:assert/strict";
import { test } from "node:test";
import type { RouteRowLike } from "../src/pages/channels/channel-route";
import type { ChannelView, RouteHealth } from "../src/llm-types";
import { buildChannelHealthRows } from "../src/pages/overview/channel-health-model";
import type { StatusResponse } from "../src/types";

function makeChannel(id: string, label: string): ChannelView {
  return {
    id,
    label,
    kind: "llm",
    protocol: "auto",
    base_url: "https://api.example.com",
    has_key: true,
    model: "gpt-4.1-mini",
    enabled: true,
    params: { temperature: 0, max_tokens: 0, disable_thinking: true },
  };
}

test("WG: 渠道健康表最近耗时只读 RouteHealth.last_latency_ms，缺失返回 null（界面显示 —）", () => {
  const chA = makeChannel("ch_a", "Primary");
  const chB = makeChannel("ch_b", "Backup");
  const health: Record<string, RouteHealth> = {
    ch_a: { state: "ok", last_latency_ms: 185, last_success_at: "2026-12-27T01:00:00Z" },
    ch_b: { state: "ok" },
  };
  const data = {
    status: { state: "stopped" },
    settings: { engine: "", model: "", auto_start: false },
    model_revision: "",
    selected_backend: "",
    deployments: [],
    operations: [],
    route_order: ["ch_a", "ch_b"],
    channels: [chA, chB],
    route_health: health,
  } as StatusResponse;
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
    now: Date.parse("2026-12-27T01:00:05Z"),
    locale: "zh-CN",
    uiLang: "zh-CN",
    // 即使旧 latencyMap 里有值，缺失 last_latency_ms 也应返回 null。
    latencyMap: new Map([
      ["ch_a", 999],
      ["ch_b", 42],
    ]),
  });

  assert.equal(rows.find((r) => r.id === "ch_a")?.latencyMs, 185);
  assert.equal(rows.find((r) => r.id === "ch_b")?.latencyMs, null);
});
