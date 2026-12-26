import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveLocalStatus, isLocalStandby } from "../src/pages/channels/channel-route";
import type { ChannelView } from "../src/llm-types";

const cloudCh: ChannelView = {
  id: "ch_cloud",
  label: "Caowo",
  kind: "llm",
  protocol: "openai_chat",
  base_url: "https://api.example.com",
  has_key: true,
  model: "gpt-4o-mini",
  enabled: true,
  params: { temperature: 0, max_tokens: 0, disable_thinking: true },
};

test("isLocalStandby：本地排在可用云端之后且未运行时为备用", () => {
  assert.equal(
    isLocalStandby({
      rows: [
        { id: "ch_cloud", inRoute: true, channel: cloudCh },
        { id: "local", inRoute: true },
      ],
      health: { ch_cloud: { state: "ok" }, local: { state: "ok" } },
      localDeployed: true,
      localState: "stopped",
    }),
    true,
  );

  // 本地已经在运行或加载中 -> 不算备用
  assert.equal(
    isLocalStandby({
      rows: [
        { id: "ch_cloud", inRoute: true, channel: cloudCh },
        { id: "local", inRoute: true },
      ],
      health: { ch_cloud: { state: "ok" }, local: { state: "ok" } },
      localDeployed: true,
      localState: "running",
    }),
    false,
  );
  assert.equal(
    isLocalStandby({
      rows: [
        { id: "ch_cloud", inRoute: true, channel: cloudCh },
        { id: "local", inRoute: true },
      ],
      health: { ch_cloud: { state: "ok" }, local: { state: "ok" } },
      localDeployed: true,
      localState: "loading",
    }),
    false,
  );

  // 云端不可用（冷却 / 失败 / 无 Key / 停用）-> 本地不是备用
  for (const state of ["cooldown", "failed", "disabled"] as const) {
    assert.equal(
      isLocalStandby({
        rows: [
          { id: "ch_cloud", inRoute: true, channel: cloudCh },
          { id: "local", inRoute: true },
        ],
        health: { ch_cloud: { state }, local: { state: "ok" } },
        localDeployed: true,
        localState: "stopped",
      }),
      false,
    );
  }
  assert.equal(
    isLocalStandby({
      rows: [
        { id: "ch_cloud", inRoute: true, channel: { ...cloudCh, has_key: false } },
        { id: "local", inRoute: true },
      ],
      health: { ch_cloud: { state: "ok" }, local: { state: "ok" } },
      localDeployed: true,
      localState: "stopped",
    }),
    false,
  );
  assert.equal(
    isLocalStandby({
      rows: [
        { id: "local", inRoute: true },
        { id: "ch_cloud", inRoute: true, channel: cloudCh },
      ],
      health: { ch_cloud: { state: "ok" }, local: { state: "ok" } },
      localDeployed: true,
      localState: "stopped",
    }),
    false,
  );
});

test("deriveLocalStatus：备用状态输出中英文文案，不显示已停止或运行中", () => {
  const now = Date.parse("2026-12-24T08:00:00.000Z");
  const zh = deriveLocalStatus({
    hasModel: true,
    hasEngine: true,
    autoStart: true,
    state: "stopped",
    stateLabel: "已停止",
    backend: "cuda",
    standby: true,
    now,
    en: false,
  });
  assert.equal(zh.text, "备用 · 用到时才启动");
  assert.equal(zh.tone, "off");

  const en = deriveLocalStatus({
    hasModel: true,
    hasEngine: true,
    autoStart: true,
    state: "stopped",
    stateLabel: "Stopped",
    backend: "cuda",
    standby: true,
    now,
    en: true,
  });
  assert.equal(en.text, "Standby · starts when needed");
  assert.equal(en.tone, "off");
});
