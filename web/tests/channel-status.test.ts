import { test } from "node:test";
import assert from "node:assert/strict";
import { probeErrorMessage } from "../src/pages/channels/channel-errors";
import {
  channelPushSignature,
  computeRouteMetrics,
  deriveChannelStatus,
  deriveLocalStatus,
} from "../src/pages/channels/channel-route";
import {
  buildTestSnapshot,
  clampMaxTokens,
  getConnectionOverrides,
  isChannelDraftDirty,
  isTestSnapshotEqual,
} from "../src/pages/channels/channel-draft";
import type { ChannelDraft, ChannelView } from "../src/llm-types";

const baseChannel: ChannelView = {
  id: "ch_1",
  label: "Primary",
  kind: "llm",
  protocol: "auto",
  base_url: "https://api.example.com",
  has_key: true,
  model: "model-a",
  enabled: true,
  params: { temperature: 0, max_tokens: 0, disable_thinking: true },
};

const baseDraft: ChannelDraft = {
  id: "ch_1",
  label: "Primary",
  kind: "llm",
  protocol: "auto",
  base_url: "https://api.example.com",
  model: "model-a",
  enabled: true,
  params: { temperature: 0, max_tokens: 0, disable_thinking: true },
};

test("deriveChannelStatus：唯一主状态覆盖停用、无 Key、冷却、half_open、失败、ok+上次测试失败、正常", () => {
  const now = Date.parse("2026-12-23T10:00:00.000Z");

  assert.deepEqual(
    deriveChannelStatus({ channel: { ...baseChannel, enabled: false }, inRoute: true, now, en: false }),
    { tone: "off", text: "已停用" },
  );
  assert.deepEqual(
    deriveChannelStatus({ channel: { ...baseChannel, has_key: false }, inRoute: true, now, en: false }),
    { tone: "error", text: "缺少 Key" },
  );
  const cooling = deriveChannelStatus({
    channel: baseChannel,
    inRoute: true,
    health: { state: "cooldown", until: "2026-12-23T10:00:05.000Z", last_error_detail: "rate limit" },
    now,
    en: false,
  });
  assert.equal(cooling.tone, "warn");
  assert.equal(cooling.text, "冷却中 5 秒");
  assert.equal(cooling.detail, "rate limit");

  assert.deepEqual(
    deriveChannelStatus({
      channel: baseChannel,
      inRoute: true,
      health: { state: "half_open", last_error_detail: "probing" },
      now,
      en: false,
    }),
    { tone: "warn", text: "等待重试", detail: "probing" },
  );
  assert.deepEqual(
    deriveChannelStatus({
      channel: baseChannel,
      inRoute: true,
      health: { state: "failed", last_error_detail: "bad key" },
      now,
      en: false,
    }),
    { tone: "error", text: "失败", detail: "bad key" },
  );
  assert.equal(
    deriveChannelStatus({
      channel: baseChannel,
      inRoute: true,
      health: { state: "ok" },
      lastTest: { ok: false, at: now, error: "http_502" },
      now,
      en: false,
    }).text,
    "上次测试未通过",
  );
  assert.equal(
    deriveChannelStatus({
      channel: baseChannel,
      inRoute: true,
      health: { state: "ok" },
      lastTest: { ok: false, at: now },
      now,
      en: false,
    }).tone,
    "warn",
  );
  assert.deepEqual(
    deriveChannelStatus({ channel: baseChannel, inRoute: true, health: { state: "ok" }, now, en: false }),
    { tone: "ok", text: "正常" },
  );
});

test("deriveLocalStatus：冷却颜色统一为 warn，副行显示后端或翻译后的错误", () => {
  const now = Date.parse("2026-12-23T10:00:00.000Z");
  const cooling = deriveLocalStatus({
    hasModel: true,
    hasEngine: true,
    autoStart: true,
    state: "cooldown",
    stateLabel: "崩溃冷却保护",
    health: { state: "cooldown", until: "2026-12-23T10:00:08.000Z", last_error: "runtime_cooldown", last_error_detail: "oom" },
    backend: "cuda",
    now,
    en: false,
  });
  assert.equal(cooling.tone, "warn");
  assert.equal(cooling.text, "冷却中 8 秒");
  assert.equal(cooling.detail, "oom");
  assert.ok(!cooling.sub.includes("runtime_cooldown"));

  const running = deriveLocalStatus({
    hasModel: true,
    hasEngine: true,
    autoStart: true,
    state: "running",
    stateLabel: "运行中",
    backend: "cuda",
    now,
    en: false,
  });
  assert.equal(running.tone, "ok");
  assert.equal(running.sub, "CUDA");
});

test("computeRouteMetrics：路由计数、首个高亮与 localFirst 只算已启用渠道", () => {
  const disabledCloud: ChannelView = { ...baseChannel, id: "ch_off", enabled: false, has_key: true };
  const noKeyCloud: ChannelView = { ...baseChannel, id: "ch_nokey", enabled: true, has_key: false };
  const m = computeRouteMetrics([
    { id: "ch_off", inRoute: true, channel: disabledCloud },
    { id: "local", inRoute: true },
    { id: "ch_nokey", inRoute: true, channel: noKeyCloud },
  ]);
  assert.equal(m.enabledCount, 2);
  assert.equal(m.firstEnabledId, "local");
  assert.equal(m.localFirst, true);
  assert.equal(m.hasAvailableCloud, false);
  assert.equal(m.fastlaneEffective, false);

  const m2 = computeRouteMetrics([
    { id: "local", inRoute: true },
    { id: "ch_1", inRoute: true, channel: baseChannel },
  ]);
  assert.equal(m2.fastlaneEffective, true);
});

test("channelPushSignature：涵盖 protocol、detected、base_url、kind、cold_start_fastlane", () => {
  const s0 = channelPushSignature({ routeOrder: ["ch_1"], coldStartFastlane: false, channels: [baseChannel] });
  assert.notEqual(
    s0,
    channelPushSignature({ routeOrder: ["ch_1"], coldStartFastlane: true, channels: [baseChannel] }),
  );
  assert.notEqual(
    s0,
    channelPushSignature({
      routeOrder: ["ch_1"],
      coldStartFastlane: false,
      channels: [{ ...baseChannel, protocol: "anthropic" }],
    }),
  );
  assert.notEqual(
    s0,
    channelPushSignature({
      routeOrder: ["ch_1"],
      coldStartFastlane: false,
      channels: [{ ...baseChannel, detected: { "model-a": "gemini" } }],
    }),
  );
  assert.notEqual(
    s0,
    channelPushSignature({
      routeOrder: ["ch_1"],
      coldStartFastlane: false,
      channels: [{ ...baseChannel, base_url: "https://other.example.com" }],
    }),
  );
  assert.notEqual(
    s0,
    channelPushSignature({
      routeOrder: ["ch_1"],
      coldStartFastlane: false,
      channels: [{ ...baseChannel, kind: "deepl" }],
    }),
  );
});

test("isChannelDraftDirty 与 clampMaxTokens 逐字段与边界校验", () => {
  assert.equal(isChannelDraftDirty(baseDraft, { ...baseDraft }, "", false), false);
  assert.equal(isChannelDraftDirty(baseDraft, { ...baseDraft, label: "Other" }, "", false), true);
  assert.equal(
    isChannelDraftDirty(
      baseDraft,
      { ...baseDraft, params: { temperature: 0, max_tokens: 1024, disable_thinking: true } },
      "",
      false,
    ),
    true,
  );
  assert.equal(isChannelDraftDirty(baseDraft, baseDraft, "sk-1", false), true);
  assert.equal(isChannelDraftDirty(baseDraft, baseDraft, "", true), true);

  assert.equal(clampMaxTokens(-100), 0);
  assert.equal(clampMaxTokens(99999), 65536);
  assert.equal(clampMaxTokens("abc"), 0);
  assert.equal(clampMaxTokens("2048.6"), 2049);
});

test("getConnectionOverrides 与测试快照", () => {
  assert.equal(getConnectionOverrides(baseChannel, baseDraft, ""), undefined);
  assert.deepEqual(
    getConnectionOverrides(baseChannel, { ...baseDraft, base_url: "https://new.example.com" }, ""),
    { kind: "llm", base_url: "https://new.example.com", protocol: "auto" },
  );
  assert.deepEqual(getConnectionOverrides(baseChannel, baseDraft, "sk-new"), {
    kind: "llm",
    base_url: "https://api.example.com",
    protocol: "auto",
    api_key: "sk-new",
  });

  const snap = buildTestSnapshot(baseDraft, "sk-1", "model-a");
  assert.equal(isTestSnapshotEqual(snap, buildTestSnapshot(baseDraft, "sk-1", "model-a")), true);
  assert.equal(
    isTestSnapshotEqual(snap, buildTestSnapshot({ ...baseDraft, model: "model-b" }, "sk-1")),
    false,
  );
  assert.equal(isTestSnapshotEqual(snap, buildTestSnapshot(baseDraft, "sk-2", "model-a")), false);
  assert.equal(
    isTestSnapshotEqual(snap, buildTestSnapshot({ ...baseDraft, protocol: "gemini" }, "sk-1", "model-a")),
    false,
  );
});

test("probeErrorMessage 走统一字典并附带 C1 detail", () => {
  const msg = probeErrorMessage("http_502", "zh-CN", "upstream timeout");
  assert.ok(msg.includes("502"));
  assert.ok(msg.includes("upstream timeout"));
  const enMsg = probeErrorMessage("cloud_auth_rejected", "en", "invalid token");
  assert.ok(enMsg.includes("401/403"));
  assert.ok(enMsg.includes("invalid token"));
});
