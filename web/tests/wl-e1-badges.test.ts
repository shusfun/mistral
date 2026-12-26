import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChannelView } from "../src/llm-types";
import { computeNavBadges } from "../src/nav-badges";
import { buildNavGroups } from "../src/routes";
import type { DeploymentView, OperationItem } from "../src/types";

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

function makeDeployment(id: string, state: string): DeploymentView {
  return {
    id,
    model: "hy-mt",
    backend: "cpu",
    auto_start: false,
    idle_minutes: 10,
    tuning: {},
    fingerprint: "fp",
    status: {
      state,
      backend: "cpu",
      model: "hy-mt",
      revision: "r1",
      updated_at: "2026-12-27T00:00:00Z",
      active: 0,
      requests: 0,
    },
  };
}

function makeEngineInstallOp(
  id: string,
  state: OperationItem["state"],
  updatedAt: string,
): OperationItem {
  return {
    id,
    kind: "install",
    asset_kind: "engine",
    state,
    progress: 0,
    total: 0,
    step: state === "failed" ? "downloading" : "ready",
    trace_id: `t-${id}`,
    updated_at: updatedAt,
  };
}

test("WL-E1: 故障渠道 + 待确认术语 22 + 失败实例同时存在时三者语义各异", () => {
  const chA = makeChannel("ch_a");
  const chB = makeChannel("ch_b");
  const badges = computeNavBadges({
    routeOrder: ["ch_a", "ch_b"],
    channels: [chA, chB],
    routeHealth: {
      ch_a: { state: "failed" },
      ch_b: { state: "ok" },
    },
    pendingGlossary: 22,
    deployments: [makeDeployment("d1", "failed")],
    operations: [],
    runningOps: 0,
    runningDeployments: 0,
  });

  assert.ok(badges.channels);
  assert.ok(badges.channels.tone === "fault" || badges.channels.tone === "attention");
  assert.deepEqual(badges.glossary, { count: 22, tone: "info" });
  assert.deepEqual(badges["local-models"], { label: "!", tone: "fault" });
  assert.notEqual(badges.channels.tone, badges.glossary.tone);
  assert.notEqual(badges.glossary.tone, badges["local-models"].tone);
  assert.notEqual(badges.channels.tone, badges["local-models"].tone);

  const groups = buildNavGroups("zh-CN", badges);
  const localItem = groups.flatMap((g) => g.items).find((i) => i.id === "local-models");
  assert.equal(localItem?.badgeLabel, "!");
  assert.equal(localItem?.tone, "fault");
  const glossaryItem = groups.flatMap((g) => g.items).find((i) => i.id === "glossary");
  assert.equal(glossaryItem?.badge, 22);
  assert.equal(glossaryItem?.tone, "info");
});

test("WL-E1: 无失败实例仅有运行中部署时 local-models 返回 info 计数", () => {
  const badges = computeNavBadges({
    deployments: [makeDeployment("d1", "running"), makeDeployment("d2", "stopped")],
    operations: [],
    runningOps: 0,
    runningDeployments: 1,
  });
  assert.deepEqual(badges["local-models"], { count: 1, tone: "info" });

  const groups = buildNavGroups("zh-CN", badges);
  const localItem = groups.flatMap((g) => g.items).find((i) => i.id === "local-models");
  assert.equal(localItem?.badge, 1);
  assert.equal(localItem?.badgeLabel, undefined);
  assert.equal(localItem?.tone, "info");
});

test("WL-E1: 运行时安装失败后又成功时不标故障，失败为最近一次时标 fault", () => {
  const recovered = computeNavBadges({
    deployments: [makeDeployment("d1", "stopped")],
    operations: [
      makeEngineInstallOp("op1", "failed", "2026-12-27T01:00:00Z"),
      makeEngineInstallOp("op2", "success", "2026-12-27T02:00:00Z"),
    ],
    runningOps: 0,
    runningDeployments: 0,
  });
  assert.equal(recovered["local-models"], undefined);

  const failedLatest = computeNavBadges({
    deployments: [makeDeployment("d1", "running")],
    operations: [
      makeEngineInstallOp("op1", "success", "2026-12-27T01:00:00Z"),
      makeEngineInstallOp("op2", "failed", "2026-12-27T02:00:00Z"),
    ],
    runningOps: 0,
    runningDeployments: 1,
  });
  assert.deepEqual(failedLatest["local-models"], { label: "!", tone: "fault" });
});

test("WL-E1 (负向): 只有待确认术语时 channels 无角标；无任何实例时 local-models 无角标", () => {
  const badges = computeNavBadges({
    routeOrder: ["ch_a"],
    channels: [makeChannel("ch_a")],
    routeHealth: { ch_a: { state: "ok" } },
    pendingGlossary: 5,
    deployments: [],
    operations: [],
    runningOps: 0,
    runningDeployments: 0,
  });
  assert.equal(badges.channels, undefined);
  assert.deepEqual(badges.glossary, { count: 5, tone: "info" });
  assert.equal(badges["local-models"], undefined);
});
