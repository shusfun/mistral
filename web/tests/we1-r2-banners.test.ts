import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChannelView } from "../src/llm-types";
import { pickTranslateBanner } from "../src/pages/translate/translate-banners";

const makeChannel = (
  id: string,
  label: string,
  extra: Partial<ChannelView> = {},
): ChannelView =>
  ({
    id,
    label,
    kind: "llm",
    base_url: "https://example.com/v1",
    has_key: true,
    enabled: true,
    params: {
      temperature: 0,
      max_tokens: 1024,
      disable_thinking: false,
    },
    ...extra,
  }) as ChannelView;

describe("WE1-R2: translate page route degradation & empty channel banners", () => {
  it("shows attention banner naming Backup when primary is half_open and Backup is ok", () => {
    const banner = pickTranslateBanner({
      en: false,
      noSourceDisplayError: null,
      hasCloudChannel: true,
      routing: "",
      routeOrder: ["ch_openai", "ch_backup", "local"],
      channels: [
        makeChannel("ch_openai", "OpenAI"),
        makeChannel("ch_backup", "Backup"),
      ],
      routeHealth: {
        ch_openai: { state: "half_open" },
        ch_backup: { state: "ok" },
        local: { state: "disabled" },
      },
      primaryRoute: {
        id: "ch_openai",
        kind: "cloud",
        label: "OpenAI",
        model: "gpt-4o-mini",
        min_cache_tier: "cloud",
      },
      nowMs: Date.parse("2026-12-26T16:00:00Z"),
    });

    assert.ok(banner, "expected a degradation banner for half_open primary");
    assert.equal(banner.tone, "attention");
    assert.ok(banner.reason.includes("OpenAI"), `reason missing OpenAI: ${banner.reason}`);
    assert.ok(banner.reason.includes("Backup"), `reason missing Backup: ${banner.reason}`);
    assert.equal(banner.impact, "正在等待试探恢复");
    assert.equal(banner.action.label, "查看渠道");
    assert.equal(banner.action.target, "channels");
  });

  it("shows cooldown countdown impact when primary is cooling down and Backup serves", () => {
    const nowMs = Date.parse("2026-12-26T16:00:00Z");
    const banner = pickTranslateBanner({
      en: false,
      noSourceDisplayError: null,
      hasCloudChannel: true,
      routing: "",
      routeOrder: ["ch_openai", "ch_backup", "local"],
      channels: [
        makeChannel("ch_openai", "OpenAI"),
        makeChannel("ch_backup", "Backup"),
      ],
      routeHealth: {
        ch_openai: { state: "cooldown", until: "2026-12-26T16:00:45Z" },
        ch_backup: { state: "ok" },
        local: { state: "disabled" },
      },
      primaryRoute: {
        id: "ch_openai",
        kind: "cloud",
        label: "OpenAI",
        model: "gpt-4o-mini",
        min_cache_tier: "cloud",
      },
      nowMs,
    });

    assert.ok(banner);
    assert.equal(banner.tone, "attention");
    assert.equal(banner.reason, "主渠道 OpenAI 连接失败，已自动改用 Backup。");
    assert.equal(banner.impact, "约 45 秒后重试主渠道");
    assert.equal(banner.action.label, "查看渠道");
  });

  it("shows no_key impact when primary has no API key and Backup serves", () => {
    const banner = pickTranslateBanner({
      en: false,
      noSourceDisplayError: null,
      hasCloudChannel: true,
      routing: "",
      routeOrder: ["ch_openai", "ch_backup"],
      channels: [
        makeChannel("ch_openai", "OpenAI", { has_key: false }),
        makeChannel("ch_backup", "Backup"),
      ],
      routeHealth: {
        ch_openai: { state: "ok" },
        ch_backup: { state: "ok" },
      },
    });

    assert.ok(banner);
    assert.equal(banner.tone, "attention");
    assert.equal(banner.reason, "主渠道 OpenAI 连接失败，已自动改用 Backup。");
    assert.equal(banner.impact, "主渠道未填 API Key");
  });

  it("shows fault banner when primary failed and no healthy serving route exists", () => {
    const banner = pickTranslateBanner({
      en: false,
      noSourceDisplayError: null,
      hasCloudChannel: true,
      routing: "",
      routeOrder: ["ch_openai", "local"],
      channels: [makeChannel("ch_openai", "OpenAI")],
      routeHealth: {
        ch_openai: { state: "failed" },
        local: { state: "disabled" },
      },
    });

    assert.ok(banner);
    assert.equal(banner.tone, "fault");
    assert.equal(banner.reason, "没有可用的翻译渠道");
    assert.equal(banner.action.label, "查看渠道");
    assert.equal(banner.action.target, "channels");
  });

  it("returns null when primary channel is healthy", () => {
    const banner = pickTranslateBanner({
      en: false,
      noSourceDisplayError: null,
      hasCloudChannel: true,
      routing: "",
      routeOrder: ["ch_openai", "ch_backup", "local"],
      channels: [
        makeChannel("ch_openai", "OpenAI"),
        makeChannel("ch_backup", "Backup"),
      ],
      routeHealth: {
        ch_openai: { state: "ok" },
        ch_backup: { state: "ok" },
        local: { state: "disabled" },
      },
    });

    assert.equal(banner, null);
  });

  it("shows fault banner instead of local-only message when no cloud channels and local is disabled", () => {
    const banner = pickTranslateBanner({
      en: false,
      noSourceDisplayError: null,
      hasCloudChannel: false,
      routing: "",
      routeOrder: ["local"],
      channels: [],
      routeHealth: {
        local: { state: "disabled" },
      },
    });

    assert.ok(banner);
    assert.equal(banner.tone, "fault");
    assert.equal(banner.reason, "没有可用的翻译渠道");
    assert.equal(banner.impact, "添加一个云端渠道，或部署本地模型");
    assert.equal(banner.action.label, "添加渠道");
    assert.equal(banner.action.target, "channels:new");
  });

  it("treats local last_error=install_engine_and_model_first as unavailable", () => {
    const banner = pickTranslateBanner({
      en: false,
      noSourceDisplayError: null,
      hasCloudChannel: false,
      routing: "",
      routeOrder: ["local"],
      channels: [],
      routeHealth: {
        local: { state: "failed", last_error: "install_engine_and_model_first" },
      },
    });

    assert.ok(banner);
    assert.equal(banner.tone, "fault");
    assert.equal(banner.reason, "没有可用的翻译渠道");
    assert.equal(banner.impact, "添加一个云端渠道，或部署本地模型");
    assert.equal(banner.action.label, "添加渠道");
  });

  it("shows local-only info banner only when no cloud channel and local model is actually running", () => {
    const banner = pickTranslateBanner({
      en: false,
      noSourceDisplayError: null,
      hasCloudChannel: false,
      routing: "",
      routeOrder: ["local"],
      channels: [],
      routeHealth: {
        local: { state: "ok" },
      },
    });

    assert.ok(banner);
    assert.equal(banner.tone, "attention");
    assert.equal(banner.reason, "尚未配置云端渠道，当前由本地模型翻译");
    assert.equal(banner.action.label, "添加渠道");
    assert.equal(banner.action.target, "channels:new");
  });

  it("keeps noSourceDisplayError highest priority", () => {
    const banner = pickTranslateBanner({
      en: false,
      noSourceDisplayError: "install_engine_and_model_first",
      hasCloudChannel: false,
      routing: "",
      routeOrder: ["local"],
      channels: [],
      routeHealth: { local: { state: "disabled" } },
    });

    assert.ok(banner);
    assert.equal(banner.tone, "fault");
    assert.equal(banner.kind, "no-source");
  });
});
