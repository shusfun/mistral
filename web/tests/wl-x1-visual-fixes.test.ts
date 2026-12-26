import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import * as logLinesMod from "../src/pages/tasks/log-lines";

const webRoot = resolve(import.meta.dirname, "..");

function readWeb(rel: string): string {
  return readFileSync(resolve(webRoot, rel), "utf8");
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

test("WL-X1 #1: 总览渠道健康表操作按钮挪进「操作」列且不折行，「状态」列仅留状态与原因", () => {
  const sectionSrc = readWeb("src/pages/overview/ChannelHealthSection.tsx");
  const cssSrc = readWeb("src/pages/overview/overview.css");
  const modelSrc = readWeb("src/pages/overview/channel-health-model.ts");

  // 纯模型保留 actions 字段
  assert.match(modelSrc, /actions:\s*ChannelHealthRowAction\[\]/);

  // status 列不再渲染 r.actions
  const statusStart = sectionSrc.indexOf('key: "status"');
  const nextColStart = sectionSrc.indexOf('key: "latency"', statusStart);
  assert.ok(statusStart !== -1 && nextColStart !== -1, "应存在 status 与 latency 列");
  const statusBlock = sectionSrc.slice(statusStart, nextColStart);
  assert.doesNotMatch(statusBlock, /r\.actions\.map/, "状态列不应再渲染 r.actions 按钮");

  // 显式 actions 列承载 r.actions 按钮（在前）与 Menu（在后），不再用独立的 rowMenu 空列
  assert.doesNotMatch(sectionSrc, /rowMenu=\{getRowMenu\}/, "不应再单独传 rowMenu 产生空菜单列");
  const actionsStart = sectionSrc.indexOf('key: "actions"');
  assert.ok(actionsStart !== -1, "应定义显式 actions 列");
  const actionsBlock = sectionSrc.slice(actionsStart);
  assert.match(actionsBlock, /header:\s*en\s*\?\s*"Actions"\s*:\s*"操作"/);
  const btnIdx = actionsBlock.indexOf("r.actions.map");
  const menuIdx = actionsBlock.indexOf("<Menu");
  assert.ok(btnIdx !== -1 && menuIdx !== -1 && btnIdx < menuIdx, "actions 列中按钮应在前、Menu 在后");

  // 列宽足够放下两个 sm 按钮 + 「…」
  const widthMatch = actionsBlock.match(/width:\s*"(\d+)px"/);
  assert.ok(widthMatch, "actions 列应明确设置像素宽度");
  assert.ok(Number(widthMatch![1]) >= 180, `actions 列宽应 >= 180px，实际 ${widthMatch![1]}px`);

  // CSS 禁止折行
  assert.match(cssSrc, /\.ov-row-actions\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(cssSrc, /\.ov-row-actions\s*\{[^}]*flex-wrap:\s*nowrap/);
});

test("WL-X1 #2: describeLogEmptyState 覆盖全部为空、无过滤 0 行、级别隐藏 N 行、搜索 + 级别同时", () => {
  const describeLogEmptyState = (
    logLinesMod as {
      describeLogEmptyState?: (input: {
        total: number;
        matched: number;
        levelFiltered: boolean;
        query: string;
        lang?: string | null;
      }) => { text: string; showAllAction: boolean };
    }
  ).describeLogEmptyState;

  assert.equal(typeof describeLogEmptyState, "function", "log-lines.ts 应导出 describeLogEmptyState");

  // 全部为空
  const allEmptyZh = describeLogEmptyState!({
    total: 0,
    matched: 0,
    levelFiltered: false,
    query: "",
    lang: "zh-CN",
  });
  assert.equal(allEmptyZh.showAllAction, false);
  assert.match(allEmptyZh.text, /暂无日志/);

  const allEmptyEn = describeLogEmptyState!({
    total: 0,
    matched: 0,
    levelFiltered: true,
    query: "",
    lang: "en",
  });
  assert.equal(allEmptyEn.showAllAction, false);
  assert.match(allEmptyEn.text, /No log entries/i);

  // 无过滤 0 行（无级别过滤但搜索无结果）
  const noMatchZh = describeLogEmptyState!({
    total: 12,
    matched: 0,
    levelFiltered: false,
    query: "missing",
    lang: "zh-CN",
  });
  assert.equal(noMatchZh.showAllAction, false);
  assert.match(noMatchZh.text, /missing/);

  // 只级别过滤隐藏 N 行
  const hiddenZh = describeLogEmptyState!({
    total: 245,
    matched: 0,
    levelFiltered: true,
    query: "",
    lang: "zh-CN",
  });
  assert.equal(hiddenZh.showAllAction, true);
  assert.match(hiddenZh.text, /245/);
  assert.match(hiddenZh.text, /只看错误和警告/);
  assert.match(hiddenZh.text, /隐藏/);

  const hiddenEn = describeLogEmptyState!({
    total: 245,
    matched: 0,
    levelFiltered: true,
    query: "",
    lang: "en",
  });
  assert.equal(hiddenEn.showAllAction, true);
  assert.match(hiddenEn.text, /245/);
  assert.match(hiddenEn.text, /hidden/i);

  // 搜索 + 级别过滤同时：有 M 行命中搜索词但全部非错误/警告
  const queryHiddenZh = describeLogEmptyState!({
    total: 245,
    matched: 7,
    levelFiltered: true,
    query: "engine",
    lang: "zh-CN",
  });
  assert.equal(queryHiddenZh.showAllAction, true);
  assert.match(queryHiddenZh.text, /engine/);
  assert.match(queryHiddenZh.text, /7/);
  assert.match(queryHiddenZh.text, /0/);
  assert.match(queryHiddenZh.text, /错误或警告/);

  const queryHiddenEn = describeLogEmptyState!({
    total: 245,
    matched: 7,
    levelFiltered: true,
    query: "engine",
    lang: "en",
  });
  assert.equal(queryHiddenEn.showAllAction, true);
  assert.match(queryHiddenEn.text, /engine/);
  assert.match(queryHiddenEn.text, /7/);
  assert.match(queryHiddenEn.text, /error/i);

  // 搜索 + 级别过滤同时：全局 0 命中
  const queryZeroZh = describeLogEmptyState!({
    total: 245,
    matched: 0,
    levelFiltered: true,
    query: "nope",
    lang: "zh-CN",
  });
  assert.equal(queryZeroZh.showAllAction, false);
  assert.match(queryZeroZh.text, /nope/);

  // buildReadableLogView 提供 unfilteredMatchCount 供空态与计数使用
  const rawLogs = [
    JSON.stringify({ time: "2026-12-27T01:00:00Z", level: "INFO", msg: "engine ready" }),
    JSON.stringify({ time: "2026-12-27T01:01:00Z", level: "INFO", msg: "engine idle" }),
  ].join("\n");
  const view = logLinesMod.buildReadableLogView(rawLogs, {
    query: "engine",
    mode: "matched",
    onlyErrorWarn: true,
    lang: "zh-CN",
  }) as {
    lines: unknown[];
    matchCount: number;
    unfilteredMatchCount?: number;
    hiddenByLevel?: number;
  };
  assert.equal(view.lines.length, 0);
  assert.equal(view.matchCount, 0);
  assert.equal(view.unfilteredMatchCount, 2);
  assert.equal(view.hiddenByLevel, 2);
});

test("WL-X1 #2/#3: LogsTab 默认关闭错误过滤、空态提供显示全部按钮、空搜索隐藏分段切换、底部禁用跳到最新", () => {
  const src = readWeb("src/pages/tasks/LogsTab.tsx");
  assert.match(src, /useState\(false\);\s*\/\/\s*onlyErrorWarn|const \[onlyErrorWarn, setOnlyErrorWarn\] = useState\(false\);/);
  assert.match(src, /describeLogEmptyState\(/);
  assert.match(src, /显示全部日志/);
  assert.match(src, /setOnlyErrorWarn\(false\)/);
  assert.match(src, /\{hasQuery \? \(\s*<SegmentedControl/);
  assert.match(src, /disabled=\{view\.lines\.length === 0 \|\| atBottom\}/);
  assert.match(src, /onScroll=/);
});

test("WL-X1 #4: 日志事件名映射人话、时间精确到秒（跨天带日期）、详情行内紧凑按钮", () => {
  const cases: Array<[string, Record<string, unknown>, string, string]> = [
    ["operation.start", {}, "任务开始", "Task started"],
    ["operation.end", {}, "任务结束", "Task finished"],
    ["operation.end", { error: null }, "任务结束", "Task finished"],
    ["operation.end", { error: "" }, "任务结束", "Task finished"],
    ["operation.end", { error: "network_error" }, "任务失败", "Task failed"],
    ["runtime.start", {}, "引擎启动", "Engine started"],
    ["runtime.exit", {}, "引擎退出", "Engine exited"],
    ["runtime.ready", {}, "引擎就绪", "Engine ready"],
    ["runtime.first_probe", {}, "引擎首次探测", "Engine first probe"],
    ["custom.unknown", {}, "custom.unknown", "custom.unknown"],
  ];

  for (const [ev, extra, expectedZh, expectedEn] of cases) {
    const raw = JSON.stringify({
      time: "2026-12-27T01:02:03Z",
      level: "INFO",
      msg: ev,
      ...extra,
    });
    assert.equal(logLinesMod.parseLogLine(raw, "zh-CN").message, expectedZh, `zh: ${ev} ${JSON.stringify(extra)}`);
    assert.equal(logLinesMod.parseLogLine(raw, "en").message, expectedEn, `en: ${ev} ${JSON.stringify(extra)}`);
  }

  // 时间显示到秒：同一本地日仅 HH:MM:SS，跨天带 YYYY-MM-DD HH:MM:SS
  const formatLogTime = (
    logLinesMod as {
      formatLogTime?: (raw: unknown, lang?: string | null, nowMs?: number) => string;
    }
  ).formatLogTime;
  assert.equal(typeof formatLogTime, "function", "log-lines.ts 应导出 formatLogTime");

  const sample = new Date(2026, 11, 27, 9, 5, 7);
  const sameDayNow = new Date(2026, 11, 27, 18, 0, 0).getTime();
  const nextDayNow = new Date(2026, 11, 28, 1, 0, 0).getTime();
  assert.equal(
    formatLogTime!(sample.toISOString(), "zh-CN", sameDayNow),
    `${pad2(sample.getHours())}:${pad2(sample.getMinutes())}:${pad2(sample.getSeconds())}`,
  );
  assert.equal(
    formatLogTime!(sample.toISOString(), "zh-CN", nextDayNow),
    `2026-12-27 ${pad2(sample.getHours())}:${pad2(sample.getMinutes())}:${pad2(sample.getSeconds())}`,
  );
  assert.equal(formatLogTime!(null, "zh-CN", sameDayNow), "—");
  assert.equal(formatLogTime!("not-a-date", "zh-CN", sameDayNow), "—");

  // LogsTab 不再使用占满整行的 Disclosure 包裹日志详情
  const logsSrc = readWeb("src/pages/tasks/LogsTab.tsx");
  assert.doesNotMatch(logsSrc, /<Disclosure\b/, "日志详情折叠应改为行内紧凑按钮，不再用占满整行的 Disclosure");
  assert.match(logsSrc, /class="tl-mark"/, "搜索命中应保留高亮标记");
});

test("WL-X1 #5: 任务页 TasksTab 收窄状态/开始/耗时列宽，优先把空间留给任务列", () => {
  const src = readWeb("src/pages/tasks/TasksTab.tsx");
  const getWidth = (key: string): number => {
    const start = src.indexOf(`key: "${key}"`);
    assert.ok(start !== -1, `应存在列 ${key}`);
    const slice = src.slice(start, start + 220);
    const m = slice.match(/width:\s*"(\d+)px"/);
    assert.ok(m, `列 ${key} 应有像素宽度`);
    return Number(m![1]);
  };

  const statusW = getWidth("status");
  const startedW = getWidth("started");
  const durationW = getWidth("duration");
  const actionsW = getWidth("actions");
  assert.ok(statusW <= 112, `status 列应 <= 112px，实际 ${statusW}px`);
  assert.ok(startedW <= 92, `started 列应 <= 92px，实际 ${startedW}px`);
  assert.ok(durationW <= 80, `duration 列应 <= 80px，实际 ${durationW}px`);
  assert.ok(
    statusW + startedW + durationW + actionsW <= 520,
    `固定列宽总和应 <= 520px，实际 ${statusW + startedW + durationW + actionsW}px`,
  );
});
