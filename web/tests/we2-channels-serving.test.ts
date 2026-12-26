import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ChannelView } from "../src/llm-types";
import { deriveFaultBannerModel } from "../src/pages/channels/channel-display";
import { servingRouteId } from "../src/pages/channels/channel-route";

const makeChannel = (id: string, label: string, overrides: Partial<ChannelView> = {}): ChannelView => ({
  id,
  label,
  kind: "llm",
  protocol: "openai_chat",
  base_url: `https://${id}.example.com`,
  has_key: true,
  model: "gpt-4.1-mini",
  enabled: true,
  params: { temperature: 0, temperature_set: false, max_tokens: 0, disable_thinking: true },
  ...overrides,
});

test("servingRouteId：主渠道 cooldown、Backup ok 时返回 Backup", () => {
  const rows = [
    { id: "ch_primary", inRoute: true, channel: makeChannel("ch_primary", "OpenAI") },
    { id: "ch_backup", inRoute: true, channel: makeChannel("ch_backup", "Backup") },
  ];
  assert.equal(
    servingRouteId(rows, {
      ch_primary: { tone: "warn" },
      ch_backup: { tone: "ok" },
    }),
    "ch_backup",
  );
});

test("servingRouteId：全部 ok 时返回顺序里的第一个参与路由渠道", () => {
  const rows = [
    { id: "ch_1", inRoute: true, channel: makeChannel("ch_1", "OpenAI") },
    { id: "ch_2", inRoute: true, channel: makeChannel("ch_2", "Backup") },
  ];
  assert.equal(
    servingRouteId(rows, {
      ch_1: { tone: "ok" },
      ch_2: { tone: "ok" },
    }),
    "ch_1",
  );
});

test("servingRouteId：全部故障时返回 null（负向）", () => {
  const rows = [
    { id: "ch_1", inRoute: true, channel: makeChannel("ch_1", "OpenAI") },
    { id: "ch_2", inRoute: true, channel: makeChannel("ch_2", "Backup") },
  ];
  assert.equal(
    servingRouteId(rows, {
      ch_1: { tone: "error" },
      ch_2: { tone: "warn" },
    }),
    null,
  );
});

test("servingRouteId：本地未部署排第一、云端 ok 在后时返回云端", () => {
  const rows = [
    { id: "local", inRoute: true },
    { id: "ch_cloud", inRoute: true, channel: makeChannel("ch_cloud", "OpenAI") },
  ];
  assert.equal(
    servingRouteId(
      rows,
      {
        local: { tone: "off" },
        ch_cloud: { tone: "ok" },
      },
      { localDeployed: false },
    ),
    "ch_cloud",
  );
  // 即使状态表误标 local 为 ok，未部署时也必须跳过
  assert.equal(
    servingRouteId(
      rows,
      {
        local: { tone: "ok" },
        ch_cloud: { tone: "ok" },
      },
      { localDeployed: false },
    ),
    "ch_cloud",
  );
});

test("servingRouteId：未参与路由或已停用但 tone 为 ok 的渠道不会被选中", () => {
  const rows = [
    { id: "ch_out", inRoute: false, channel: makeChannel("ch_out", "Out") },
    { id: "ch_off", inRoute: true, channel: makeChannel("ch_off", "Off", { enabled: false }) },
    { id: "ch_ok", inRoute: true, channel: makeChannel("ch_ok", "Active") },
  ];
  assert.equal(
    servingRouteId(rows, {
      ch_out: { tone: "ok" },
      ch_off: { tone: "ok" },
      ch_ok: { tone: "ok" },
    }),
    "ch_ok",
  );
});

test("deriveFaultBannerModel：fallback 名与 servingRouteId 一致，缺 Key 备用不会被误报为已改用", () => {
  const now = Date.parse("2026-12-27T00:00:00.000Z");
  const rows = [
    { id: "ch_1", inRoute: true, channel: makeChannel("ch_1", "OpenAI") },
    { id: "ch_2", inRoute: true, channel: makeChannel("ch_2", "NoKeyBackup", { has_key: false }) },
    { id: "ch_3", inRoute: true, channel: makeChannel("ch_3", "Backup") },
  ];
  const health = {
    ch_1: { state: "cooldown" as const, failures: 2, last_error: "cloud_connection_failed" },
    ch_2: { state: "ok" as const },
    ch_3: { state: "ok" as const },
  };
  const statusById = {
    ch_1: { tone: "warn" as const },
    ch_2: { tone: "error" as const },
    ch_3: { tone: "ok" as const },
  };
  const expectedId = servingRouteId(rows, statusById, { localDeployed: false });
  assert.equal(expectedId, "ch_3");

  // 即使不显式传 statusById，deriveFaultBannerModel 也不应把缺 Key 的 ch_2 当作 fallback
  const banner = deriveFaultBannerModel({
    rows,
    health,
    localDeployed: false,
    now,
    en: false,
  });
  assert.ok(banner);
  assert.equal(banner.fallbackLabel, "Backup");
  assert.ok(banner.reason.includes("已改用 Backup"));
  assert.ok(!banner.reason.includes("NoKeyBackup"));
});

test("channels.css：1280 宽隐藏 .ch-cell-label，900 宽媒体查询下显示行内标签", () => {
  const cssPath = resolve(import.meta.dirname, "../src/pages/channels/channels.css");
  const css = readFileSync(cssPath, "utf8");

  const mqStart = css.indexOf("@media (max-width: 900px)");
  assert.ok(mqStart >= 0, "缺少 @media (max-width: 900px)");

  const basePart = css.slice(0, mqStart);
  const narrowPart = css.slice(mqStart);

  // 基础规则（1280 宽）必须默认隐藏 .ch-cell-label
  assert.match(basePart, /\.ch-cell-label\s*\{[^}]*display\s*:\s*none\s*;/);

  // 900 宽媒体查询中如果隐藏了 .ch-list-head，必须同时显示 .ch-cell-label
  if (/\.ch-list-head\s*\{[^}]*display\s*:\s*none\s*;/.test(narrowPart)) {
    assert.match(narrowPart, /\.ch-cell-label\s*\{[^}]*display\s*:\s*(inline|inline-flex|inline-block)\s*;/);
  }
});

test("ChannelsPage 与 ChannelRowList：未部署状态统一使用 unknown", () => {
  const pageSrc = readFileSync(resolve(import.meta.dirname, "../src/pages/ChannelsPage.tsx"), "utf8");
  const listSrc = readFileSync(resolve(import.meta.dirname, "../src/pages/channels/ChannelRowList.tsx"), "utf8");
  assert.match(pageSrc, /state="unknown"\s+label=\{en\s*\?\s*"Not deployed"\s*:\s*"未部署"\}/);
  assert.match(listSrc, /isLocal && localControls\.showDeployLink[\s\S]{0,220}state="unknown"/);
});
