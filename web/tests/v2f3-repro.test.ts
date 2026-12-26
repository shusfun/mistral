import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyChannelErrorTone,
  formatAdaptationNote,
  formatChannelModelLabel,
  probeErrorMessage,
} from "../src/pages/channels/channel-errors";
import {
  coldStartBlockReason,
  deriveChannelStatus,
} from "../src/pages/channels/channel-route";
import { isChannelDraftDirty } from "../src/pages/channels/channel-draft";
import { computeNavBadges, isEditableElementFocused } from "../src/nav-badges";
import type { ChannelDraft, ChannelView } from "../src/llm-types";

const baseChannel: ChannelView = {
  id: "ch_1",
  label: "cawo",
  kind: "llm",
  protocol: "auto",
  base_url: "https://api.example.com",
  has_key: true,
  model: "claude-sonnet-5",
  enabled: true,
  params: { temperature: 0, temperature_set: false, max_tokens: 0, disable_thinking: true },
};

const baseDraft: ChannelDraft = {
  id: "ch_1",
  label: "cawo",
  kind: "llm",
  protocol: "auto",
  base_url: "https://api.example.com",
  model: "claude-sonnet-5",
  enabled: true,
  params: { temperature: 0, temperature_set: false, max_tokens: 0, disable_thinking: true },
};

test("probeErrorMessage：提取原始 JSON 人话，不透出 JSON 结构", () => {
  const raw502 =
    '{"error":{"message":"Upstream access forbidden, please contact administrator","type":"upstream_error"},"type":"error"}';
  const msg502 = probeErrorMessage("cloud_upstream_forbidden", "zh-CN", raw502);
  assert.ok(!msg502.includes("{"), `不应含原始 JSON: ${msg502}`);
  assert.ok(!msg502.includes('"type"'), `不应含 JSON 字段: ${msg502}`);
  assert.ok(msg502.includes("拒绝访问"));
  assert.ok(msg502.includes("Upstream access forbidden"));

  const raw400 =
    '{"error":{"message":"claude-haiku-5-5 does not support non-default temperature","type":"invalid_request_error"},"type":"error"}';
  const msg400 = probeErrorMessage("cloud_param_unsupported", "zh-CN", raw400);
  assert.ok(!msg400.includes("{"), `不应含原始 JSON: ${msg400}`);
  assert.ok(msg400.includes("does not support non-default temperature"));

  const rawHtml = "<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body>Oops</body></html>";
  const msgHtml = probeErrorMessage("http_502", "zh-CN", rawHtml);
  assert.ok(!msgHtml.includes("<html"), `不应含 HTML 标签: ${msgHtml}`);
  assert.ok(msgHtml.includes("502 Bad Gateway"));
});

test("classifyChannelErrorTone：需要用户动手的标红，会自愈的标黄", () => {
  for (const code of [
    "cloud_upstream_forbidden",
    "cloud_quota_exhausted",
    "deepl_quota_exceeded",
    "cloud_param_unsupported",
    "cloud_bad_request",
    "cloud_auth_rejected",
    "deepl_auth_rejected",
    "cloud_key_required",
    "deepl_key_required",
    "invalid_api_key",
    "http_401",
    "http_403",
    "http_402",
    "http_400",
    "http_422",
    "DEEPL_HTTP_456",
  ]) {
    assert.equal(classifyChannelErrorTone(code), "error", `${code} 应标红`);
  }

  for (const code of [
    "cloud_rate_limited",
    "cloud_connection_failed",
    "http_429",
    "http_408",
    "http_500",
    "http_502",
    "http_503",
    "http_504",
    "http_529",
    "DEEPL_HTTP_429",
  ]) {
    assert.equal(classifyChannelErrorTone(code), "warn", `${code} 应标黄`);
  }
});

test("deriveChannelStatus：上次测试失败按错误严重度区分红黄", () => {
  const now = Date.parse("2026-12-24T02:00:00.000Z");
  const permanent = deriveChannelStatus({
    channel: baseChannel,
    inRoute: true,
    health: { state: "ok" },
    lastTest: { ok: false, at: now, error: "cloud_upstream_forbidden" },
    now,
    en: false,
  });
  assert.equal(permanent.tone, "error");

  const transient = deriveChannelStatus({
    channel: baseChannel,
    inRoute: true,
    health: { state: "ok" },
    lastTest: { ok: false, at: now, error: "cloud_rate_limited" },
    now,
    en: false,
  });
  assert.equal(transient.tone, "warn");
});

test("isChannelDraftDirty 识别 temperature_set 与 temperature 变化", () => {
  assert.equal(isChannelDraftDirty(baseDraft, { ...baseDraft }, "", false), false);
  assert.equal(
    isChannelDraftDirty(
      baseDraft,
      { ...baseDraft, params: { ...baseDraft.params!, temperature_set: true, temperature: 0 } },
      "",
      false,
    ),
    true,
  );
  assert.equal(
    isChannelDraftDirty(
      { ...baseDraft, params: { ...baseDraft.params!, temperature_set: true, temperature: 0.2 } },
      { ...baseDraft, params: { ...baseDraft.params!, temperature_set: true, temperature: 0.5 } },
      "",
      false,
    ),
    true,
  );
});

test("formatAdaptationNote 与 formatChannelModelLabel 与 coldStartBlockReason", () => {
  const note = formatAdaptationNote(["omit_temperature", "max_completion_tokens"], false);
  assert.ok(note.includes("温度"));
  assert.ok(note.includes("max_completion_tokens"));
  assert.equal(formatAdaptationNote([], false), "");

  assert.equal(formatChannelModelLabel("cawo", "claude-sonnet-5", false), "cawo · claude-sonnet-5");
  assert.equal(formatChannelModelLabel("DeepL Free", "", false, "deepl"), "DeepL Free · DeepL");

  assert.equal(
    coldStartBlockReason({ localDeployed: false, localFirst: false, hasAvailableCloud: true, en: false }),
    "先下载并启用本地模型",
  );
  assert.equal(
    coldStartBlockReason({ localDeployed: true, localFirst: false, hasAvailableCloud: true, en: false }),
    "先在渠道页把本地模型排到启用渠道的第一位",
  );
  assert.equal(
    coldStartBlockReason({ localDeployed: true, localFirst: true, hasAvailableCloud: false, en: false }),
    "先添加并启用一个已填 Key 的云端渠道",
  );
  assert.equal(
    coldStartBlockReason({ localDeployed: true, localFirst: true, hasAvailableCloud: true, en: false }),
    "",
  );
});

test("computeNavBadges：渠道 failed 红点、仅冷却黄点、待审批配对红点", () => {
  const b1 = computeNavBadges({
    routeHealth: {
      ch_a: { state: "failed" },
      ch_b: { state: "cooldown" },
    },
    pendingPairings: [{ status: "pending" }],
    runningOps: 2,
    runningDeployments: 1,
  });
  assert.deepEqual(b1.channels, { count: 2, tone: "attention" });
  // WL 视觉复审 A#4 规则变更：待审批是需操作不是故障，改用 attention。
  assert.deepEqual(b1.pending, { count: 1, tone: "attention" });
  assert.equal(b1.tasks, 2);
  assert.deepEqual(b1["local-models"], { count: 1, tone: "info" });

  const b2 = computeNavBadges({
    routeHealth: {
      ch_a: { state: "cooldown" },
      ch_b: { state: "half_open" },
    },
    pendingPairings: [],
    runningOps: 0,
    runningDeployments: 0,
  });
  assert.deepEqual(b2.channels, { count: 2, tone: "attention" });
  assert.equal(b2.pending, undefined);

  const b3 = computeNavBadges({
    routeHealth: { ch_a: { state: "ok" } },
    pendingPairings: [{ status: "approved" }],
    runningOps: 0,
    runningDeployments: 0,
  });
  assert.equal(b3.channels, undefined);
  assert.equal(b3.pending, undefined);
});

test("isEditableElementFocused：识别输入框与可编辑区域", () => {
  assert.equal(isEditableElementFocused(null), false);
  assert.equal(isEditableElementFocused({ tagName: "INPUT" }), true);
  assert.equal(isEditableElementFocused({ tagName: "TEXTAREA" }), true);
  assert.equal(isEditableElementFocused({ tagName: "SELECT" }), true);
  assert.equal(isEditableElementFocused({ tagName: "BUTTON" }), false);
  assert.equal(isEditableElementFocused({ tagName: "DIV", isContentEditable: true }), true);
});
