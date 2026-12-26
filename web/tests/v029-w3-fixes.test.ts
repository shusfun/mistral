import assert from "node:assert/strict";
import test from "node:test";
import { aggregateCacheScopes, buildCacheClearTarget } from "../src/cache-view";
import type { ChannelView, RouteHealth } from "../src/llm-types";
import { resolveOverviewHeaderState } from "../src/overview-view";

function makeChannel(overrides: Partial<ChannelView> = {}): ChannelView {
  return {
    id: "ch_oai",
    label: "OpenAI",
    kind: "llm",
    protocol: "openai_chat",
    base_url: "https://api.openai.com",
    has_key: true,
    model: "gpt-4o-mini",
    enabled: true,
    params: { temperature: 0, max_tokens: 0, disable_thinking: true },
    ...overrides,
  };
}

test("w3b2 #1: buildCacheClearTarget 对单 scope 但有 route_id 时仍按 { route_id, model } 清理", () => {
  const ch = makeChannel({ id: "ch_1", label: "MyProxy", model: "gpt-4o-mini" });
  const rows = aggregateCacheScopes(
    [
      {
        scope: "ch_1:gpt-4o-mini-tv3",
        route_id: "ch_1",
        model: "gpt-4o-mini",
        entries: 12,
        bytes: 120,
        hits: 6,
        misses: 2,
      },
      {
        scope: "ch_1:default",
        route_id: "ch_1",
        entries: 4,
        bytes: 40,
        hits: 1,
        misses: 1,
      },
      {
        scope: "legacy:old.host",
        entries: 3,
        bytes: 30,
        hits: 1,
        misses: 1,
      },
    ],
    [ch],
    false,
  );

  const byScope = new Map(rows.map((r) => [r.scope, r]));
  const withModel = byScope.get("ch_1:gpt-4o-mini-tv3");
  const withoutModel = byScope.get("ch_1:default");
  const legacy = byScope.get("legacy:old.host");
  assert.ok(withModel);
  assert.ok(withoutModel);
  assert.ok(legacy);
  assert.equal(withModel.scopes.length, 1);
  assert.equal(withoutModel.scopes.length, 1);

  assert.deepEqual(buildCacheClearTarget(withModel), {
    route_id: "ch_1",
    model: "gpt-4o-mini",
  });
  assert.deepEqual(buildCacheClearTarget(withoutModel), {
    route_id: "ch_1",
  });
  assert.deepEqual(buildCacheClearTarget(legacy), {
    scope: "legacy:old.host",
  });
  assert.deepEqual(
    buildCacheClearTarget({
      route_id: "   ",
      model: "gpt-4o-mini",
      scope: "legacy:blank-route",
      scopes: ["legacy:blank-route"],
    }),
    { scope: "legacy:blank-route" },
  );
  assert.deepEqual(
    buildCacheClearTarget({
      route_id: "",
      model: "gpt-4o-mini",
      scope: "legacy:empty-route",
      scopes: ["legacy:empty-route"],
    }),
    { scope: "legacy:empty-route" },
  );
});

test("w3b2 #2: 无本地模型且第一顺位云端渠道冷却/探测恢复中时，概览页头显示 warn 自动恢复", () => {
  const chDisabled = makeChannel({ id: "ch_dis", label: "Disabled", enabled: false });
  const chOai = makeChannel({ id: "ch_oai", label: "OpenAI", enabled: true });

  const cooldownZh = resolveOverviewHeaderState({
    routeOrder: ["ch_dis", "ch_oai", "local"],
    channels: [chDisabled, chOai],
    health: { ch_oai: { state: "cooldown", until: "2026-12-25T00:05:00Z" } },
    primaryRoute: { id: "", kind: "none", label: "", model: "", min_cache_tier: "" },
    stateText: "未安装",
    stateTone: "off",
    en: false,
  });
  assert.equal(cooldownZh.tone, "warn");
  assert.equal(cooldownZh.statusText, "云端优先 · OpenAI 冷却中（等待自动恢复）");
  assert.equal(
    cooldownZh.description,
    "OpenAI 当前冷却中，恢复后自动恢复翻译；目前无备用本地模型可接管。",
  );

  const cooldownEn = resolveOverviewHeaderState({
    routeOrder: ["ch_oai"],
    channels: [chOai],
    health: { ch_oai: { state: "cooldown", until: "2026-12-25T00:05:00Z" } },
    primaryRoute: null,
    stateText: "Not installed",
    stateTone: "off",
    en: true,
  });
  assert.equal(cooldownEn.tone, "warn");
  assert.equal(cooldownEn.statusText, "Cloud first · OpenAI cooling down (auto-recovering)");
  assert.equal(
    cooldownEn.description,
    "OpenAI is currently cooling down and will resume automatically; no local standby model is installed.",
  );

  const halfOpenZh = resolveOverviewHeaderState({
    routeOrder: ["ch_oai"],
    channels: [chOai],
    health: { ch_oai: { state: "half_open", probing: true } },
    primaryRoute: null,
    stateText: "未安装",
    stateTone: "off",
    en: false,
  });
  assert.equal(halfOpenZh.tone, "warn");
  assert.equal(halfOpenZh.statusText, "云端优先 · OpenAI 探测恢复中（等待自动恢复）");
  assert.equal(
    halfOpenZh.description,
    "OpenAI 当前探测恢复中，恢复后自动恢复翻译；目前无备用本地模型可接管。",
  );

  const halfOpenEn = resolveOverviewHeaderState({
    routeOrder: ["ch_oai"],
    channels: [chOai],
    health: { ch_oai: { state: "half_open", probing: true } },
    primaryRoute: null,
    stateText: "Not installed",
    stateTone: "off",
    en: true,
  });
  assert.equal(halfOpenEn.tone, "warn");
  assert.equal(halfOpenEn.statusText, "Cloud first · OpenAI recovering (auto-recovering)");
  assert.equal(
    halfOpenEn.description,
    "OpenAI is currently recovering and will resume automatically; no local standby model is installed.",
  );
});

test("w3b2 #3: mode=none 时非自愈失败/无已启用渠道/local 排第一仍保持红点「没有可用路由」", () => {
  const chOai = makeChannel({ id: "ch_oai", label: "OpenAI", enabled: true });
  const chDis = makeChannel({ id: "ch_dis", label: "Disabled", enabled: false });

  const cases: Array<{
    name: string;
    routeOrder: string[];
    channels: ChannelView[];
    health: Record<string, RouteHealth>;
  }> = [
    {
      name: "permanent failure",
      routeOrder: ["ch_oai"],
      channels: [chOai],
      health: { ch_oai: { state: "failed", last_error: "auth_failed" } },
    },
    {
      name: "no health record",
      routeOrder: ["ch_oai"],
      channels: [chOai],
      health: {},
    },
    {
      name: "local before cloud",
      routeOrder: ["local", "ch_oai"],
      channels: [chOai],
      health: { ch_oai: { state: "cooldown", until: "2026-12-25T00:05:00Z" } },
    },
    {
      name: "no enabled channels",
      routeOrder: ["ch_dis"],
      channels: [chDis],
      health: { ch_dis: { state: "cooldown", until: "2026-12-25T00:05:00Z" } },
    },
  ];

  for (const tc of cases) {
    const res = resolveOverviewHeaderState({
      routeOrder: tc.routeOrder,
      channels: tc.channels,
      health: tc.health,
      primaryRoute: { id: "", kind: "none", label: "", model: "", min_cache_tier: "" },
      stateText: "未安装",
      stateTone: "off",
      en: false,
    });
    assert.equal(res.tone, "error", tc.name);
    assert.equal(res.statusText, "没有可用路由", tc.name);
  }
});

test("w3b2 #4: mode=local 且第一顺位云端异常时共享辅助逻辑保持原有提示", () => {
  const chOai = makeChannel({ id: "ch_oai", label: "OpenAI", enabled: true });

  const cooldownLocal = resolveOverviewHeaderState({
    routeOrder: ["ch_oai", "local"],
    channels: [chOai],
    health: { ch_oai: { state: "cooldown", until: "2026-12-25T00:05:00Z" } },
    primaryRoute: { id: "local", kind: "local", label: "本地模型", model: "HY-MT1.5", min_cache_tier: "" },
    stateText: "运行中",
    stateTone: "ok",
    en: false,
  });
  assert.equal(cooldownLocal.tone, "warn");
  assert.equal(cooldownLocal.statusText, "云端优先 · OpenAI 冷却中（暂由本地接管）");

  const failedLocal = resolveOverviewHeaderState({
    routeOrder: ["ch_oai", "local"],
    channels: [chOai],
    health: { ch_oai: { state: "failed", last_error: "auth_failed" } },
    primaryRoute: { id: "local", kind: "local", label: "本地模型", model: "HY-MT1.5", min_cache_tier: "" },
    stateText: "运行中",
    stateTone: "ok",
    en: false,
  });
  assert.equal(failedLocal.tone, "error");
  assert.equal(failedLocal.statusText, "云端优先 · OpenAI 不可用（暂由本地接管）");
});
