import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ChannelView, RouteHealth } from "../src/llm-types";
import { computeRouteMetrics, formatRouteSummary } from "../src/pages/channels/channel-route";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(HERE, "..");
const readWeb = (rel: string) => fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");

const makeChannel = (overrides: Partial<ChannelView> = {}): ChannelView => ({
  id: "ch_1",
  label: "OpenAI",
  kind: "llm",
  protocol: "openai_chat",
  base_url: "http://127.0.0.1:19879",
  has_key: true,
  model: "gpt-4.1-mini",
  enabled: true,
  params: { temperature: 0, max_tokens: 0, disable_thinking: true },
  ...overrides,
});

test("WL-X2 #1: 渠道页副标题反映启用渠道异常数（含本地），红点图例覆盖本地引擎", () => {
  const rows = [
    { id: "ch_1", inRoute: true, channel: makeChannel({ id: "ch_1", label: "OpenAI" }) },
    { id: "ch_2", inRoute: true, channel: makeChannel({ id: "ch_2", label: "Backup" }) },
    { id: "local", inRoute: true },
    { id: "ch_off", inRoute: true, channel: makeChannel({ id: "ch_off", enabled: false }) },
  ];

  // 无异常时保持原文
  const healthyMetrics = computeRouteMetrics(rows.slice(0, 3), {
    localDeployed: true,
    health: {
      ch_1: { state: "ok" },
      ch_2: { state: "ok" },
      local: { state: "ok" },
    },
    localState: "running",
  }) as ReturnType<typeof computeRouteMetrics> & { abnormalCount?: number };
  assert.equal(healthyMetrics.abnormalCount, 0);
  assert.equal(formatRouteSummary(healthyMetrics, false), "3 个渠道在用 · 共 3 个");
  assert.equal(formatRouteSummary(healthyMetrics, true), "3 active · 3 total");

  // 有异常：cooldown + half_open + 本地 failed；已停用渠道的 failed 不计入
  const health: Record<string, RouteHealth> = {
    ch_1: { state: "cooldown" },
    ch_2: { state: "half_open" },
    ch_off: { state: "failed" },
  };
  const degradedMetrics = computeRouteMetrics(rows, {
    localDeployed: true,
    health,
    localState: "failed",
  }) as ReturnType<typeof computeRouteMetrics> & { abnormalCount?: number };
  assert.equal(degradedMetrics.abnormalCount, 3);
  assert.equal(
    formatRouteSummary(degradedMetrics, false),
    "3 个渠道在用，3 个异常（1 个停用）",
  );
  assert.equal(
    formatRouteSummary(degradedMetrics, true),
    "3 active, 3 degraded (1 disabled)",
  );

  // 全部启用且 2 个异常（截图场景：OpenAI 冷却中 + 本地模型失败）
  const shotMetrics = computeRouteMetrics(rows.slice(0, 3), {
    localDeployed: true,
    health: {
      ch_1: { state: "cooldown" },
      ch_2: { state: "ok" },
      local: { state: "failed" },
    },
    localState: "failed",
  }) as ReturnType<typeof computeRouteMetrics> & { abnormalCount?: number };
  assert.equal(shotMetrics.abnormalCount, 2);
  assert.equal(formatRouteSummary(shotMetrics, false), "3 个渠道在用，2 个异常");
  assert.equal(formatRouteSummary(shotMetrics, true), "3 active, 2 degraded");

  // 红点图例补上本地引擎
  const pageSrc = readWeb("src/pages/ChannelsPage.tsx");
  assert.match(pageSrc, /Key、权限、额度、配置或本地引擎有问题，改好后重新测试/);
  assert.match(pageSrc, /local engine/i);
});

test("WL-X2 #2: 渠道页 900 宽下 .ch-row-meta 字段之间使用 ::before 圆点分隔", () => {
  const css = readWeb("src/pages/channels/channels.css");
  const mqStart = css.indexOf("@media (max-width: 900px)");
  assert.ok(mqStart >= 0, "缺少 @media (max-width: 900px)");
  const narrow = css.slice(mqStart);
  assert.match(
    narrow,
    /\.ch-row-meta\s*>\s*:not\(:first-child\)::before\s*\{[^}]*content:\s*"·"[^}]*color:\s*var\(--color-muted\)/s,
  );
  assert.match(narrow, /\.rt-concurrency::before/);
  assert.match(narrow, /\.ch-status-reason::before/);
});

test("WL-X2 #3: 渠道行测试按钮改用脉冲图标 IconActivity 并标注「测试连接」", () => {
  const src = readWeb("src/pages/channels/ChannelRowList.tsx");
  assert.doesNotMatch(src, /\bIconPlay\b/);
  assert.match(src, /\bIconActivity\b/);
  assert.match(src, /测试连接/);
  assert.match(src, /Test connection/);
});

test("WL-X2 #4: 渠道页本地模型失败行提供不折行的「查看日志」和「修复」次按钮", () => {
  const src = readWeb("src/pages/channels/ChannelRowList.tsx");
  assert.match(src, /onNavigate\("tasks",\s*"logs\/engine"\)/);
  assert.match(src, /onNavigate\("local-models",\s*"instances"\)/);
  assert.match(src, /查看日志/);
  assert.match(src, /修复/);
  assert.match(src, /ch-local-fault-actions/);

  const css = readWeb("src/pages/channels/channels.css");
  assert.match(css, /\.ch-local-fault-actions[^{]*\{[^}]*white-space:\s*nowrap/s);
  assert.match(css, /\.ch-row-has-local-fault/);
});

test("WL-X2 #5: 图片翻译 OCR 失败空态首个按钮为 primary 其余 secondary，正文防词中断行", () => {
  const tsx = readWeb("src/pages/translate/ImageOcrEmptyState.tsx");
  assert.match(tsx, /actions\.map\(\(act,\s*index\)/);
  assert.match(tsx, /variant=\{index === 0 \? "primary" : "secondary"\}/);

  const css = readWeb("src/pages/translate/image-translate.css");
  assert.match(
    css,
    /\.mg-image-empty-shell\s+\.op-progress-error-text[^{]*\{[^}]*word-break:\s*keep-all;[^}]*overflow-wrap:\s*anywhere;/s,
  );
  assert.match(css, /\.mg-image-empty-shell\s+\.ui-empty-text/);
});

test("WL-X2 #6: 术语表表头全选复选框同样加深边框对比度", () => {
  const css = readWeb("src/pages/glossary/glossary.css");
  assert.match(
    css,
    /\.glp-terms-table\s+thead\s+\.ds-check-box\s+input\[type="checkbox"\]:not\(:checked\):not\(:indeterminate\)/,
  );
  assert.match(
    css,
    /\.glp-terms-table\s+thead\s+\.ds-check-box\s+input\[type="checkbox"\]:not\(:checked\):not\(:indeterminate\):hover/,
  );
  assert.doesNotMatch(css, /--status-/);
});

test("WL-X2 #7: 实例页「查看日志」内联链接禁止折行且无 button.sm 前导缩进", () => {
  const css = readWeb("src/styles.css");
  assert.match(
    css,
    /button\.lm-inline-link\.sm[^{]*\{[^}]*padding:\s*0;[^}]*white-space:\s*nowrap;/s,
  );
  assert.match(
    css,
    /\.lm-instances-table\s+\.lm-cell-sub\s*\{[^}]*word-break:\s*keep-all;[^}]*overflow-wrap:\s*anywhere;/s,
  );
});
