import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const webRoot = resolve(import.meta.dirname, "..");

type UpdateActionsMod = {
  deriveUpdateGroupActions?: (opts: {
    pluginMode?: boolean;
    hasAvailableUpdate: boolean;
    updatePendingRestart: boolean;
    en: boolean;
  }) => {
    pluginMode: boolean;
    showCheckButton: boolean;
    showInstallButton: boolean;
    managedLabel: string | null;
  };
};

type ConnectionModelMod = {
  canOpenExtensionDir?: (opts?: { pluginMode?: boolean }) => boolean;
};

type OverviewViewMod = {
  resolveRuntimeFaultReason?: (
    status: { error?: string; last_failure?: { summary?: string } | null },
    resolveErrorMessage: (code: string) => string,
  ) => string;
  formatBackendDecisionNote?: (
    decision: { reason?: string } | null | undefined,
    en: boolean,
  ) => string | null;
};

test("WJ-E5 #1: 插件模式下更新组隐藏检查/安装按钮并显示 Berth 托管文案", async () => {
  const mod = (await import("../src/pages/settings/model")) as UpdateActionsMod;
  assert.equal(
    typeof mod.deriveUpdateGroupActions,
    "function",
    "pages/settings/model.ts 应导出 deriveUpdateGroupActions",
  );

  const zh = mod.deriveUpdateGroupActions!({
    pluginMode: true,
    hasAvailableUpdate: true,
    updatePendingRestart: false,
    en: false,
  });
  assert.equal(zh.pluginMode, true);
  assert.equal(zh.showCheckButton, false);
  assert.equal(zh.showInstallButton, false);
  assert.equal(zh.managedLabel, "由 Berth 托管更新");

  const en = mod.deriveUpdateGroupActions!({
    pluginMode: true,
    hasAvailableUpdate: true,
    updatePendingRestart: false,
    en: true,
  });
  assert.equal(en.pluginMode, true);
  assert.equal(en.showCheckButton, false);
  assert.equal(en.showInstallButton, false);
  assert.equal(en.managedLabel, "Updates managed by Berth");

  const src = readFileSync(
    resolve(webRoot, "src/pages/settings/UpdateGroup.tsx"),
    "utf8",
  );
  assert.match(src, /deriveUpdateGroupActions/, "UpdateGroup 应接入 deriveUpdateGroupActions");
  assert.match(src, /plugin_mode/, "UpdateGroup 应读取 data.plugin_mode");
  assert.match(src, /<Badge\b/, "UpdateGroup 应使用 Badge 原语显示 Berth 托管文案");
});

test("WJ-E5 #2: 插件模式下扩展说明卡隐藏「打开目录」动作", async () => {
  const mod = (await import("../src/pages/connection/model")) as ConnectionModelMod;
  assert.equal(
    typeof mod.canOpenExtensionDir,
    "function",
    "pages/connection/model.ts 应导出 canOpenExtensionDir",
  );
  assert.equal(mod.canOpenExtensionDir!({ pluginMode: true }), false);

  const src = readFileSync(
    resolve(webRoot, "src/pages/connection/ClientsTab.tsx"),
    "utf8",
  );
  assert.match(src, /canOpenExtensionDir/, "ClientsTab 应接入 canOpenExtensionDir");
  assert.match(src, /plugin_mode/, "ClientsTab 应读取 data.plugin_mode");
});

test("WJ-E5 #3: 总览故障横幅优先用 last_failure.summary，并按需显示 backend_decision.reason", async () => {
  const mod = (await import("../src/overview-view")) as OverviewViewMod;
  assert.equal(
    typeof mod.resolveRuntimeFaultReason,
    "function",
    "overview-view.ts 应导出 resolveRuntimeFaultReason",
  );
  assert.equal(
    typeof mod.formatBackendDecisionNote,
    "function",
    "overview-view.ts 应导出 formatBackendDecisionNote",
  );

  const fallback = (code: string) => `mapped:${code}`;
  assert.equal(
    mod.resolveRuntimeFaultReason!(
      { error: "engine_crashed", last_failure: { summary: "显存不足" } },
      fallback,
    ),
    "显存不足",
  );
  assert.equal(
    mod.resolveRuntimeFaultReason!(
      { error: "engine_crashed", last_failure: { summary: "   " } },
      fallback,
    ),
    "mapped:engine_crashed",
  );

  assert.equal(
    mod.formatBackendDecisionNote!({ reason: "未检测到可用 GPU，选 CPU" }, false),
    "后端选择：未检测到可用 GPU，选 CPU",
  );
  assert.equal(
    mod.formatBackendDecisionNote!({ reason: "未检测到可用 GPU，选 CPU" }, true),
    "Backend: 未检测到可用 GPU，选 CPU",
  );
  assert.equal(mod.formatBackendDecisionNote!({ reason: "" }, false), null);
  assert.equal(mod.formatBackendDecisionNote!({ reason: "  " }, true), null);
  assert.equal(mod.formatBackendDecisionNote!(undefined, false), null);

  const src = readFileSync(
    resolve(webRoot, "src/pages/OverviewPage.tsx"),
    "utf8",
  );
  assert.match(
    src,
    /resolveRuntimeFaultReason/,
    "OverviewPage 故障横幅应接入 resolveRuntimeFaultReason",
  );
  assert.match(
    src,
    /formatBackendDecisionNote/,
    "OverviewPage 应接入 formatBackendDecisionNote",
  );
  assert.match(
    src,
    /backend_decision/,
    "OverviewPage 应读取 data.backend_decision",
  );
});

test("WJ-E5 #4 (负向): 非插件模式三处行为保持不变", async () => {
  const settingsMod = (await import("../src/pages/settings/model")) as UpdateActionsMod;
  const connMod = (await import("../src/pages/connection/model")) as ConnectionModelMod;
  const ovMod = (await import("../src/overview-view")) as OverviewViewMod;

  assert.equal(typeof settingsMod.deriveUpdateGroupActions, "function");
  assert.equal(typeof connMod.canOpenExtensionDir, "function");
  assert.equal(typeof ovMod.resolveRuntimeFaultReason, "function");
  assert.equal(typeof ovMod.formatBackendDecisionNote, "function");

  const withUpdate = settingsMod.deriveUpdateGroupActions!({
    pluginMode: false,
    hasAvailableUpdate: true,
    updatePendingRestart: false,
    en: false,
  });
  assert.deepEqual(withUpdate, {
    pluginMode: false,
    showCheckButton: true,
    showInstallButton: true,
    managedLabel: null,
  });

  const noUpdate = settingsMod.deriveUpdateGroupActions!({
    pluginMode: false,
    hasAvailableUpdate: false,
    updatePendingRestart: false,
    en: true,
  });
  assert.deepEqual(noUpdate, {
    pluginMode: false,
    showCheckButton: true,
    showInstallButton: false,
    managedLabel: null,
  });

  const pendingRestart = settingsMod.deriveUpdateGroupActions!({
    pluginMode: false,
    hasAvailableUpdate: true,
    updatePendingRestart: true,
    en: false,
  });
  assert.deepEqual(pendingRestart, {
    pluginMode: false,
    showCheckButton: true,
    showInstallButton: false,
    managedLabel: null,
  });

  assert.equal(connMod.canOpenExtensionDir!({ pluginMode: false }), true);
  assert.equal(connMod.canOpenExtensionDir!(), true);

  assert.equal(
    ovMod.resolveRuntimeFaultReason!({ error: "engine_crashed" }, (c) => `mapped:${c}`),
    "mapped:engine_crashed",
  );
  assert.equal(ovMod.formatBackendDecisionNote!(null, false), null);
});
