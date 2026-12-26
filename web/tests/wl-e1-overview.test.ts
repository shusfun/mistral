import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import type { ChannelView, RouteHealth } from "../src/llm-types";
import { buildChannelHealthRows } from "../src/pages/overview/channel-health-model";
import { resolveOverviewHero, type OverviewHeroModel } from "../src/pages/overview/hero-model";
import type { StatusResponse } from "../src/types";

const webRoot = resolve(import.meta.dirname, "..");

function makeChannel(id: string, label: string, enabled = true): ChannelView {
  return {
    id,
    label,
    kind: "llm",
    protocol: "openai_chat",
    base_url: "https://api.example.com",
    has_key: true,
    model: "gpt-4o-mini",
    enabled,
    params: { temperature: 0, max_tokens: 0, disable_thinking: true },
  };
}

function makeStatus(overrides: Partial<StatusResponse> = {}): StatusResponse {
  return {
    platform: "windows",
    version: "0.2.9",
    model_revision: "rev-1",
    settings: {
      theme: "system",
      language: "zh-CN",
      backend: "cpu",
      model: "hy-mt",
      auto_start: false,
      idle_minutes: 10,
      engine: "llama-cpp",
    },
    status: {
      state: "failed",
      backend: "cpu",
      model: "hy-mt",
      revision: "rev-1",
      error: "engine_start_failed",
      last_failure: {
        summary: "引擎进程启动失败，请展开日志查看详情。",
      } as StatusResponse["status"]["last_failure"],
      updated_at: "2026-12-27T00:00:00Z",
      active: 0,
      requests: 0,
    },
    route_order: ["ch_primary", "ch_backup", "local"],
    channels: [makeChannel("ch_primary", "主渠道"), makeChannel("ch_backup", "备用渠道")],
    route_health: {
      ch_primary: { state: "failed", last_error: "network_error" },
      ch_backup: { state: "ok" },
      local: { state: "failed" },
    },
    deployments: [],
    operations: [],
    backend_decision: { reason: "未检测到可用 GPU，选 CPU" } as StatusResponse["backend_decision"],
    ...overrides,
  } as StatusResponse;
}

test("WL-E1: 降级态（主渠道故障 + 本地引擎失败）无顶部引擎横幅、hero 无 note、本地行含查看日志与修复按钮", async () => {
  const heroMod = (await import("../src/pages/overview/hero-model")) as {
    selectOverviewBanners?: (input: {
      recoveredFromBackup?: boolean;
      evictedDeployments?: readonly string[];
      en: boolean;
    }) => Array<{ key: string; tone: string; reason: string }>;
  };

  assert.equal(
    typeof heroMod.selectOverviewBanners,
    "function",
    "hero-model.ts 应导出 selectOverviewBanners 纯函数",
  );

  // 降级态且无设置恢复/空闲释放时，顶部横幅为空（不含本地引擎故障条）
  const banners = heroMod.selectOverviewBanners!({
    recoveredFromBackup: false,
    evictedDeployments: [],
    en: false,
  });
  assert.deepEqual(banners, []);

  // 其它横幅规则保持不动
  const withOtherBanners = heroMod.selectOverviewBanners!({
    recoveredFromBackup: true,
    evictedDeployments: ["dep-a"],
    en: false,
  });
  assert.deepEqual(
    withOtherBanners.map((b) => b.key),
    ["recovered-from-backup", "evicted-deployments"],
  );

  const data = makeStatus();
  const health = data.route_health as Record<string, RouteHealth>;
  const hero: OverviewHeroModel = resolveOverviewHero({
    routeOrder: data.route_order!,
    channels: data.channels!,
    health,
    en: false,
  });
  assert.equal(hero.tone, "attention");
  assert.equal("note" in hero, false);

  const rows = buildChannelHealthRows({
    data,
    routeRows: [
      { id: "ch_primary", inRoute: true, channel: data.channels![0] },
      { id: "ch_backup", inRoute: true, channel: data.channels![1] },
      { id: "local", inRoute: true },
    ],
    orderLabels: { ch_primary: "1", ch_backup: "2", local: "3" },
    health,
    ready: true,
    now: Date.parse("2026-12-27T00:05:00Z"),
    locale: "zh-CN",
    uiLang: "zh-CN",
  });

  const localRow = rows.find((r) => r.id === "local") as {
    state: string;
    actions?: Array<{ kind: string; label: string; route: string; subPath?: string }>;
  };
  assert.ok(localRow);
  assert.equal(localRow.state, "fault");
  assert.ok(Array.isArray(localRow.actions), "本地故障行应包含 actions 数组");
  assert.deepEqual(
    localRow.actions!.map((a) => ({ kind: a.kind, route: a.route, subPath: a.subPath })),
    [
      { kind: "open-logs", route: "tasks", subPath: "logs/engine" },
      { kind: "repair", route: "local-models", subPath: "instances" },
    ],
  );

  // Backup「正在承接」在总览使用 ok（非 active 蓝点），文案与渠道页一致
  const backupRow = rows.find((r) => r.id === "ch_backup");
  assert.ok(backupRow);
  assert.equal(backupRow.state, "ok");
  assert.equal(backupRow.statusText, "正常 · 正在承接");

  // 英文文案同步校验
  const enRows = buildChannelHealthRows({
    data,
    routeRows: [
      { id: "ch_primary", inRoute: true, channel: data.channels![0] },
      { id: "ch_backup", inRoute: true, channel: data.channels![1] },
      { id: "local", inRoute: true },
    ],
    orderLabels: { ch_primary: "1", ch_backup: "2", local: "3" },
    health,
    ready: true,
    now: Date.parse("2026-12-27T00:05:00Z"),
    locale: "en-US",
    uiLang: "en",
  });
  const enBackup = enRows.find((r) => r.id === "ch_backup");
  assert.equal(enBackup?.state, "ok");
  assert.equal(enBackup?.statusText, "OK · active");

  // 静态结构防回归：OverviewPage 不再渲染顶部引擎 FaultBanner、HeroSection 不再渲染 note
  const overviewSrc = readFileSync(resolve(webRoot, "src/pages/OverviewPage.tsx"), "utf8");
  assert.doesNotMatch(overviewSrc, /resolveRuntimeFaultReason/);
  assert.doesNotMatch(overviewSrc, /formatBackendDecisionNote/);
  const heroSrc = readFileSync(resolve(webRoot, "src/pages/overview/HeroSection.tsx"), "utf8");
  assert.doesNotMatch(heroSrc, /ov-hero-note/);
});

test("WL-E1: 收起侧栏状态点具备 aria-label/title 且 shell.css 区分 info 样式", () => {
  const sidebarSrc = readFileSync(resolve(webRoot, "src/app/AppSidebar.tsx"), "utf8");
  assert.match(sidebarSrc, /aria-label=\{headStatusLabel\}/);
  assert.match(sidebarSrc, /title=\{headStatusLabel\}/);

  const shellCss = readFileSync(resolve(webRoot, "src/ui/shell.css"), "utf8");
  assert.match(shellCss, /\.mg-nav-count\[data-tone="info"\]/);
});
