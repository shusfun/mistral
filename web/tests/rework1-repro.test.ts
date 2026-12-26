import { test } from "node:test";
import assert from "node:assert/strict";
import { computeRouteMetrics, deriveChannelStatus, formatRouteSummary, isRouteParticipating } from "../src/pages/channels/channel-route";
import { isTranslationStale, type TranslatedSnapshot } from "../src/translate-input";
import type { ChannelView } from "../src/llm-types";

const sampleChannel = (overrides: Partial<ChannelView>): ChannelView => ({
  id: "ch_1",
  label: "Cloud",
  kind: "llm",
  protocol: "openai_chat",
  base_url: "https://api.example.com",
  has_key: true,
  model: "m1",
  enabled: true,
  params: { temperature: 0, max_tokens: 0, disable_thinking: true },
  ...overrides,
});

test("RW1 #1: deriveChannelStatus 对 half_open 返回 warn 与等待重试", () => {
  const res = deriveChannelStatus({
    channel: sampleChannel({ id: "ch_rl" }),
    inRoute: true,
    health: { state: "half_open", last_error: "cloud_rate_limited", last_error_detail: "slow down" },
    now: Date.now(),
    en: false,
  });
  assert.deepEqual(res, { tone: "warn", text: "等待重试", detail: "slow down" });
});

test("RW1 #3: 序号只给已启用且实际参与路由的行编号，顶部统计一句话说清", () => {
  const rows = [
    { id: "local", inRoute: true },
    { id: "ch_1", inRoute: true, channel: sampleChannel({ id: "ch_1" }) },
    { id: "ch_2", inRoute: true, channel: sampleChannel({ id: "ch_2" }) },
    { id: "ch_3", inRoute: true, channel: sampleChannel({ id: "ch_3" }) },
    { id: "ch_off", inRoute: true, channel: sampleChannel({ id: "ch_off", enabled: false }) },
  ];

  assert.equal(isRouteParticipating(rows[0], false), false);
  assert.equal(isRouteParticipating(rows[1], false), true);
  assert.equal(isRouteParticipating(rows[4], false), false);

  const metrics = computeRouteMetrics(rows, { localDeployed: false });
  assert.deepEqual(metrics.orderLabels, {
    local: "–",
    ch_1: "1",
    ch_2: "2",
    ch_3: "3",
    ch_off: "–",
  });
  assert.equal(metrics.activeRouteCount, 3);
  assert.equal(metrics.totalCount, 5);
  assert.equal(metrics.disabledCount, 1);
  assert.equal(metrics.localUndeployed, true);
  assert.equal(metrics.firstEnabledId, "ch_1");
  assert.equal(metrics.localFirst, false);
  assert.equal(metrics.fastlaneEffective, false);
  assert.equal(formatRouteSummary(metrics, false), "路由 3 个生效 · 共 5 个（1 个停用，本地未部署）");
  assert.equal(formatRouteSummary(metrics, true), "3 active · 5 total (1 disabled, local not deployed)");

  const deployedMetrics = computeRouteMetrics(
    [rows[0], rows[1], rows[4]],
    { localDeployed: true },
  );
  assert.equal(formatRouteSummary(deployedMetrics, false), "路由 2 个生效 · 共 3 个（1 个停用）");
  assert.equal(formatRouteSummary(deployedMetrics, true), "2 active · 3 total (1 disabled)");
});

test("RW1 #6: isTranslationStale 排除翻译中、已取消与尚未完成的状态", () => {
  const snap: TranslatedSnapshot = {
    text: "Previous text",
    targetLang: "zh-CN",
    routing: "local-first",
    model: "",
    preserveLines: false,
  };
  const edited = { ...snap, text: "Cancel test unique paragraph" };

  assert.equal(
    isTranslationStale(edited, snap, { translating: true, cancelled: false, hasCompleted: false }),
    false,
  );
  assert.equal(
    isTranslationStale(edited, snap, { translating: false, cancelled: true, hasCompleted: false }),
    false,
  );
  assert.equal(
    isTranslationStale(edited, snap, { translating: false, cancelled: false, hasCompleted: false }),
    false,
  );
  assert.equal(
    isTranslationStale(edited, snap, { translating: false, cancelled: false, hasCompleted: true }),
    true,
  );
  assert.equal(
    isTranslationStale(snap, snap, { translating: false, cancelled: false, hasCompleted: true }),
    false,
  );
});
