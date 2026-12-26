import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChannelView } from "../src/llm-types";
import { computeNavBadges } from "../src/nav-badges";

function makeChannel(id: string, enabled = true, hasKey = true): ChannelView {
  return {
    id,
    label: id,
    kind: "llm",
    protocol: "auto",
    base_url: "https://api.example.com",
    has_key: hasKey,
    model: "gpt-4.1-mini",
    enabled,
    params: { temperature: 0, max_tokens: 0, disable_thinking: true },
  };
}

test("WH-E1 #2: 渠道角标 4 态（全正常 / 降级 / 全故障 / 无渠道）", () => {
  const chA = makeChannel("ch_a", true, true);
  const chB = makeChannel("ch_b", true, true);

  // 1. 全正常 -> 无角标
  const okBadges = computeNavBadges({
    routeOrder: ["ch_a", "ch_b"],
    channels: [chA, chB],
    routeHealth: {
      ch_a: { state: "ok" },
      ch_b: { state: "ok" },
    },
    runningOps: 0,
    runningDeployments: 0,
  });
  assert.equal(okBadges.channels, undefined);

  // 2. 降级：1 个 cooldown + 1 个 ok -> attention 色数字 = 1
  const degradedBadges = computeNavBadges({
    routeOrder: ["ch_a", "ch_b"],
    channels: [chA, chB],
    routeHealth: {
      ch_a: { state: "cooldown" },
      ch_b: { state: "ok" },
    },
    runningOps: 0,
    runningDeployments: 0,
  });
  assert.deepEqual(degradedBadges.channels, { count: 1, tone: "attention" });

  // 2b. 降级：1 个 failed + 1 个 ok -> attention 色数字 = 1（仍有人承接，不标 fault）
  const failedWithFallback = computeNavBadges({
    routeOrder: ["ch_a", "ch_b"],
    channels: [chA, chB],
    routeHealth: {
      ch_a: { state: "failed" },
      ch_b: { state: "ok" },
    },
    runningOps: 0,
    runningDeployments: 0,
  });
  assert.deepEqual(failedWithFallback.channels, { count: 1, tone: "attention" });

  // 3. 全故障：所有启用路由 failed -> fault 色 "!"
  const allFailedBadges = computeNavBadges({
    routeOrder: ["ch_a", "ch_b"],
    channels: [chA, chB],
    routeHealth: {
      ch_a: { state: "failed" },
      ch_b: { state: "failed" },
    },
    runningOps: 0,
    runningDeployments: 0,
  });
  assert.deepEqual(allFailedBadges.channels, { label: "!", tone: "fault" });

  // 4a. 无渠道：route_order 为空 -> fault 色 "!"
  const emptyOrderBadges = computeNavBadges({
    routeOrder: [],
    channels: [],
    routeHealth: {},
    runningOps: 0,
    runningDeployments: 0,
  });
  assert.deepEqual(emptyOrderBadges.channels, { label: "!", tone: "fault" });

  // 4b. 无渠道：全部禁用 -> fault 色 "!"
  const allDisabledBadges = computeNavBadges({
    routeOrder: ["ch_a", "ch_b"],
    channels: [makeChannel("ch_a", false), makeChannel("ch_b", false)],
    routeHealth: {},
    runningOps: 0,
    runningDeployments: 0,
  });
  assert.deepEqual(allDisabledBadges.channels, { label: "!", tone: "fault" });
});
