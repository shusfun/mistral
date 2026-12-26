import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveRouteDegradation } from "../src/route-degradation";
import type { ChannelView } from "../src/llm-types";

const ch = (id: string, label: string, extra: Partial<ChannelView> = {}): ChannelView =>
  ({ id, label, kind: "llm", base_url: "http://x", has_key: true, enabled: true, params: {} as ChannelView["params"], ...extra }) as ChannelView;

const channels = [ch("ch_a", "OpenAI"), ch("ch_b", "Backup")];
const order = ["ch_a", "ch_b", "local"];

test("WE1: 主渠道冷却、备用承接 → 降级，承接者是 Backup 而不是 primary_route", () => {
  const d = resolveRouteDegradation({
    routeOrder: order,
    channels,
    health: { ch_a: { state: "cooldown", until: "2026-12-26T15:51:35Z" }, ch_b: { state: "ok" }, local: { state: "disabled" } },
    localLabel: "本地模型",
  });
  assert.equal(d.primary?.label, "OpenAI");
  assert.equal(d.problem, "cooldown");
  assert.equal(d.retryAt, "2026-12-26T15:51:35Z");
  assert.equal(d.serving?.label, "Backup");
});

test("WE1: 试探恢复期间同样算降级", () => {
  const d = resolveRouteDegradation({ routeOrder: order, channels, health: { ch_a: { state: "half_open" }, ch_b: { state: "ok" } }, localLabel: "本地模型" });
  assert.equal(d.problem, "half_open");
  assert.equal(d.serving?.id, "ch_b");
});

test("WE1: 全部健康 → 无问题，承接者是第一渠道", () => {
  const d = resolveRouteDegradation({ routeOrder: order, channels, health: { ch_a: { state: "ok" }, ch_b: { state: "ok" }, local: { state: "disabled" } }, localLabel: "本地模型" });
  assert.equal(d.problem, null);
  assert.equal(d.serving?.label, "OpenAI");
});

test("WE1: 没有已启用渠道、本地未部署 → primary 与 serving 都为空", () => {
  const d = resolveRouteDegradation({ routeOrder: ["local"], channels: [], health: { local: { state: "disabled" } }, localLabel: "本地模型" });
  assert.equal(d.primary, null);
  assert.equal(d.serving, null);
});

test("WE1: 停用渠道跳过，主渠道无 Key 算 no_key", () => {
  const d = resolveRouteDegradation({
    routeOrder: order,
    channels: [ch("ch_a", "OpenAI", { enabled: false }), ch("ch_b", "Backup", { has_key: false })],
    health: { ch_b: { state: "ok" }, local: { state: "ok" } },
    localLabel: "本地模型",
  });
  assert.equal(d.primary?.label, "Backup");
  assert.equal(d.problem, "no_key");
  assert.equal(d.serving?.label, "本地模型");
});
