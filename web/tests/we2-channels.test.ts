import { test } from "node:test";
import assert from "node:assert/strict";
import { formatRelativeTitle } from "@shared/design-system/format";
import type { ChannelDraft, ChannelView } from "../src/llm-types";
import {
  createChannelEditorDraftStore,
  isChannelDraftDirty,
  isModelMissingFromList,
} from "../src/pages/channels/channel-draft";
import {
  deriveFaultBannerModel,
  formatLastTestSummary,
  getLocalRowControls,
  shouldShowKindTag,
  toneToStatusState,
} from "../src/pages/channels/channel-display";
import {
  coldStartBlockReason,
  deriveLocalStatus,
} from "../src/pages/channels/channel-route";

const baseChannel = (overrides: Partial<ChannelView> = {}): ChannelView => ({
  id: "ch_primary",
  label: "OpenAI 主渠道",
  kind: "llm",
  protocol: "openai_chat",
  base_url: "https://api.example.com",
  has_key: true,
  model: "gpt-4o-mini",
  enabled: true,
  params: { temperature: 0, temperature_set: false, max_tokens: 0, disable_thinking: true },
  ...overrides,
});

const baseDraft: ChannelDraft = {
  id: "ch_primary",
  label: "OpenAI 主渠道",
  kind: "llm",
  protocol: "openai_chat",
  base_url: "https://api.example.com",
  model: "gpt-4o-mini",
  enabled: true,
  params: { temperature: 0, temperature_set: false, max_tokens: 0, disable_thinking: true },
};

test("formatLastTestSummary：有测试含相对时间、结果与绝对时间悬停；无测试显示「未测试」", () => {
  const now = Date.parse("2026-12-26T12:00:00.000Z");
  const fiveMinAgo = now - 5 * 60 * 1000;

  const emptyZh = formatLastTestSummary(null, { en: false, now });
  assert.equal(emptyZh.untested, true);
  assert.equal(emptyZh.text, "未测试");

  const emptyEn = formatLastTestSummary(undefined, { en: true, now });
  assert.equal(emptyEn.untested, true);
  assert.equal(emptyEn.text, "Not tested");

  const okZh = formatLastTestSummary(
    { ok: true, at: fiveMinAgo, latency: 42, model: "gpt-4o-mini" },
    { channelLabel: "OpenAI 主渠道", model: "gpt-4o-mini", kind: "llm", en: false, now },
  );
  assert.equal(okZh.untested, false);
  assert.equal(okZh.text, "5 分钟前 · 正常");
  assert.ok(okZh.title.includes(formatRelativeTitle(fiveMinAgo, "zh")));
  assert.ok(okZh.title.includes("42 ms"));

  const failZh = formatLastTestSummary(
    { ok: false, at: fiveMinAgo, error: "http_502", model: "gpt-4o-mini" },
    { channelLabel: "OpenAI 主渠道", model: "gpt-4o-mini", kind: "llm", en: false, now },
  );
  assert.equal(failZh.text, "5 分钟前 · 失败");
  assert.ok(failZh.title.includes(formatRelativeTitle(fiveMinAgo, "zh")));
  assert.ok(failZh.title.includes("502"));
});

test("deriveFaultBannerModel：主渠道冷却且有备用时输出完整故障横幅；全部正常返回 null", () => {
  const now = Date.parse("2026-12-26T12:00:00.000Z");
  const primary = baseChannel({ id: "ch_1", label: "OpenAI 主渠道" });
  const backup = baseChannel({ id: "ch_2", label: "备用云端渠道" });
  const rows = [
    { id: "ch_1", inRoute: true, channel: primary },
    { id: "ch_2", inRoute: true, channel: backup },
  ];

  // 负向：全部正常时返回 null
  assert.equal(
    deriveFaultBannerModel({
      rows,
      health: { ch_1: { state: "ok" }, ch_2: { state: "ok" } },
      localDeployed: true,
      now,
      en: false,
    }),
    null,
  );

  // 正向：主渠道冷却中且有备用
  const model = deriveFaultBannerModel({
    rows,
    health: {
      ch_1: {
        state: "cooldown",
        failures: 3,
        until: new Date(now + 79_000).toISOString(),
        last_error: "cloud_connection_failed",
      },
      ch_2: { state: "ok" },
    },
    localDeployed: true,
    now,
    en: false,
  });
  assert.ok(model);
  assert.equal(model.routeId, "ch_1");
  assert.equal(model.tone, "attention");
  assert.equal(model.failures, 3);
  assert.equal(model.retryInSeconds, 79);
  assert.equal(model.fallbackLabel, "备用云端渠道");
  assert.ok(model.reason.includes("OpenAI 主渠道"));
  assert.ok(model.reason.includes("3 次"));
  assert.ok(model.reason.includes("备用云端渠道"));
  assert.ok(model.impact.includes("79 秒"));
  assert.equal(model.actionLabel, "立即重试");
});

test("本地未部署：状态为「未部署」、开关禁用且展示「去部署」", () => {
  const now = Date.parse("2026-12-26T12:00:00.000Z");
  const status = deriveLocalStatus({
    hasModel: false,
    hasEngine: false,
    autoStart: true,
    state: "stopped",
    stateLabel: "已停止",
    now,
    en: false,
  });
  assert.equal(status.text, "未部署");
  assert.equal(toneToStatusState(status.tone), "off");

  const offControls = getLocalRowControls(false, false);
  assert.equal(offControls.switchDisabled, true);
  assert.equal(offControls.showDeployLink, true);
  assert.equal(offControls.statusText, "未部署");
  assert.equal(offControls.deployLabel, "去部署");

  const onControls = getLocalRowControls(true, false);
  assert.equal(onControls.switchDisabled, false);
  assert.equal(onControls.showDeployLink, false);
});

test("isChannelDraftDirty：未改或仅改空白返回 false，改 Key 返回 true", () => {
  assert.equal(isChannelDraftDirty(baseDraft, { ...baseDraft }, "", false), false);
  assert.equal(
    isChannelDraftDirty(
      baseDraft,
      {
        ...baseDraft,
        label: "  OpenAI 主渠道  ",
        base_url: " https://api.example.com ",
        model: "  gpt-4o-mini ",
      },
      "   ",
      false,
    ),
    false,
  );
  assert.equal(isChannelDraftDirty(baseDraft, { ...baseDraft }, "sk-new-key", false), true);
  assert.equal(isChannelDraftDirty(baseDraft, { ...baseDraft }, "", true), true);
});

test("isModelMissingFromList：当前模型不在拉取列表中时标注为 true", () => {
  const items = [{ id: "gpt-4o" }, { id: "gpt-4o-mini" }];
  assert.equal(isModelMissingFromList("custom-model", items), true);
  assert.equal(isModelMissingFromList(" gpt-4o-mini ", items), false);
  assert.equal(isModelMissingFromList("custom-model", []), false);
  assert.equal(isModelMissingFromList("", items), false);
});

test("channelEditorDraftStore：切页不丢未保存输入，clear 后清空", () => {
  const store = createChannelEditorDraftStore();
  store.setEditing({ open: true });
  const initial = store.ensure("new");
  store.setState({
    ...initial,
    draft: { ...initial.draft, base_url: "https://draft.example.com", model: "draft-model" },
    keyInput: "sk-draft",
  });
  const resumed = store.ensure("new");
  assert.equal(resumed.draft.base_url, "https://draft.example.com");
  assert.equal(resumed.draft.model, "draft-model");
  assert.equal(resumed.keyInput, "sk-draft");

  store.clear();
  assert.equal(store.getEditing().open, false);
  assert.equal(store.getState(), null);
});

test("shouldShowKindTag：名称等于类型名时不显示类型标签", () => {
  assert.equal(shouldShowKindTag("本地模型", "本地模型"), false);
  assert.equal(shouldShowKindTag("  本地模型 ", "本地模型"), false);
  assert.equal(shouldShowKindTag("Local model", "local model"), false);
  assert.equal(shouldShowKindTag("OpenAI", "云端"), true);
  assert.equal(shouldShowKindTag("Backup", ""), false);
});

test("deriveFaultBannerModel：half_open 无 until 显示「正在等待探测重试」，有未来 until 显示「约 N 秒后自动重试」", () => {
  const now = Date.parse("2026-12-26T12:00:00.000Z");
  const primary = baseChannel({ id: "ch_1", label: "OpenAI" });
  const backup = baseChannel({ id: "ch_2", label: "Backup" });
  const rows = [
    { id: "ch_1", inRoute: true, channel: primary },
    { id: "ch_2", inRoute: true, channel: backup },
  ];

  const withoutUntil = deriveFaultBannerModel({
    rows,
    health: {
      ch_1: { state: "half_open", failures: 1, last_error: "cloud_connection_failed" },
      ch_2: { state: "ok" },
    },
    localDeployed: false,
    now,
    en: false,
  });
  assert.ok(withoutUntil);
  assert.equal(withoutUntil.retryInSeconds, undefined);
  assert.ok(withoutUntil.impact.includes("正在等待探测重试"));
  assert.ok(!withoutUntil.impact.includes("自动重试"));

  const withUntil = deriveFaultBannerModel({
    rows,
    health: {
      ch_1: {
        state: "half_open",
        failures: 1,
        until: new Date(now + 12_000).toISOString(),
        last_error: "cloud_connection_failed",
      },
      ch_2: { state: "ok" },
    },
    localDeployed: false,
    now,
    en: false,
  });
  assert.ok(withUntil);
  assert.equal(withUntil.retryInSeconds, 12);
  assert.ok(withUntil.impact.includes("约 12 秒后自动重试"));
  assert.ok(!withUntil.impact.includes("正在等待探测重试"));
});

test("coldStartBlockReason：继续从 channel-route 导出", () => {
  assert.equal(
    coldStartBlockReason({ localDeployed: false, localFirst: true, hasAvailableCloud: true, en: false }),
    "先下载并启用本地模型",
  );
});
