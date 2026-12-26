import { test } from "node:test";
import assert from "node:assert/strict";
import type { OperationItem } from "../src/types";
import {
  MAX_LOG_LINES,
  buildLogView,
  formatTaskDuration,
  formatTaskStart,
  formatTaskSummary,
  highlightLogLines,
  isActiveTaskState,
  isDoneTaskState,
  isFailedTaskState,
  matchesTaskSearch,
  parseTasksTab,
  resolveTasksTabBadge,
  sortOperationsByStartDesc,
  taskStatusView,
  taskTargetDestination,
} from "../src/pages/tasks/tasks-view";
import {
  humanizeDiagnosticsKey,
  summarizeDiagnosticsPack,
} from "../src/pages/tasks/diagnostics-view";

function makeOp(overrides: Partial<OperationItem> = {}): OperationItem {
  return {
    id: "op-1",
    kind: "install",
    state: "running",
    progress: 0,
    total: 0,
    step: "downloading",
    trace_id: "trace-secret-123",
    updated_at: "2026-12-26T12:00:00.000Z",
    ...overrides,
  };
}

test("parseTasksTab: 空字符串与未知值归为 tasks，logs 归为 logs", () => {
  assert.equal(parseTasksTab(""), "tasks");
  assert.equal(parseTasksTab("tasks"), "tasks");
  assert.equal(parseTasksTab("unknown"), "tasks");
  assert.equal(parseTasksTab("logs"), "logs");
  assert.equal(parseTasksTab("/logs"), "logs");
  assert.equal(parseTasksTab("LOGS/tail"), "logs");
});

test("resolveTasksTabBadge: 优先失败数（含 interrupted），无失败时返回进行中数", () => {
  assert.deepEqual(
    resolveTasksTabBadge([
      { state: "running" },
      { state: "failed" },
      { state: "interrupted" },
      { state: "success" },
    ]),
    { count: 2, tone: "fault" },
  );
  assert.deepEqual(
    resolveTasksTabBadge([
      { state: "running" },
      { state: "running" },
      { state: "success" },
      { state: "cancelled" },
    ]),
    { count: 2 },
  );
  assert.deepEqual(resolveTasksTabBadge([{ state: "success" }]), { count: 0 });
});

test("filter buckets: interrupted 归失败，cancelled 不归已完成", () => {
  assert.equal(isFailedTaskState("failed"), true);
  assert.equal(isFailedTaskState("interrupted"), true);
  assert.equal(isFailedTaskState("cancelled"), false);
  assert.equal(isFailedTaskState("success"), false);

  assert.equal(isDoneTaskState("success"), true);
  assert.equal(isDoneTaskState("cancelled"), false);
  assert.equal(isDoneTaskState("interrupted"), false);

  assert.equal(isActiveTaskState("running"), true);
  assert.equal(isActiveTaskState("pending_restart"), true);
  assert.equal(isActiveTaskState("success"), false);
});

test("sortOperationsByStartDesc: 按开始时间倒序，无 started_at 回退 updated_at", () => {
  const sorted = sortOperationsByStartDesc([
    makeOp({ id: "legacy-old", updated_at: "2026-12-26T10:00:00Z" }),
    makeOp({ id: "started-mid", started_at: "2026-12-26T11:00:00Z", updated_at: "2026-12-26T14:00:00Z" }),
    makeOp({ id: "started-new", started_at: "2026-12-26T13:00:00Z", updated_at: "2026-12-26T13:05:00Z" }),
    makeOp({ id: "legacy-mid", updated_at: "2026-12-26T12:00:00Z" }),
  ]);
  assert.deepEqual(
    sorted.map((o) => o.id),
    ["started-new", "legacy-mid", "started-mid", "legacy-old"],
  );
});

test("taskStatusView: 覆盖全部分支，success 永远为 ok，跳过为 off", () => {
  assert.deepEqual(
    taskStatusView(makeOp({ state: "running", progress: 26, total: 100 }), "zh-CN"),
    { state: "active", label: "进行中 · 26%" },
  );
  assert.deepEqual(
    taskStatusView(makeOp({ state: "running", progress: 10, total: 0 }), "zh-CN"),
    { state: "active", label: "进行中" },
  );
  assert.deepEqual(
    taskStatusView(makeOp({ state: "pending_restart" }), "zh-CN"),
    { state: "attention", label: "待重启生效" },
  );
  assert.deepEqual(
    taskStatusView(makeOp({ state: "failed" }), "zh-CN"),
    { state: "fault", label: "失败" },
  );
  assert.deepEqual(
    taskStatusView(makeOp({ state: "interrupted" }), "zh-CN"),
    { state: "attention", label: "已中断" },
  );
  assert.deepEqual(
    taskStatusView(makeOp({ state: "cancelled" }), "zh-CN"),
    { state: "off", label: "已取消" },
  );
  // 负向：success（含 update already_current）永远是 ok
  assert.deepEqual(
    taskStatusView(makeOp({ kind: "update", state: "success", step: "already_current" }), "zh-CN"),
    { state: "ok", label: "已完成" },
  );
  assert.deepEqual(
    taskStatusView(makeOp({ kind: "glossary_curate", state: "success", step: "ready" }), "zh-CN"),
    { state: "ok", label: "已完成" },
  );
  // 负向：术语整理跳过返回 off 而非 fault
  const skipped = taskStatusView(
    makeOp({ kind: "glossary_curate", state: "success", step: "no_new_cache" }),
    "zh-CN",
  );
  assert.equal(skipped.state, "off");
  assert.notEqual(skipped.state, "fault");
  assert.equal(skipped.label, "已跳过");
});

test("formatTaskStart & formatTaskDuration: 无 started_at 显示未知且不显示 0 ms", () => {
  const now = Date.parse("2026-12-26T12:02:00.000Z");
  const legacyStart = formatTaskStart({ started_at: undefined }, "zh-CN", now);
  assert.equal(legacyStart.text, "未知");
  assert.equal(legacyStart.title, undefined);

  const validStart = formatTaskStart({ started_at: "2026-12-26T12:00:00.000Z" }, "zh-CN", now);
  assert.equal(validStart.text, "2 分钟前");
  assert.ok(validStart.title && validStart.title.includes("UTC"));

  // 负向：旧记录无 started_at 时绝不显示 0 ms
  const legacyDur = formatTaskDuration(
    { state: "success", started_at: undefined, updated_at: "2026-12-26T12:00:00.000Z" },
    "zh-CN",
  );
  assert.equal(legacyDur, "未知");
  assert.notEqual(legacyDur, "0 ms");

  // 进行中显示 —
  assert.equal(
    formatTaskDuration(
      {
        state: "running",
        started_at: "2026-12-26T12:00:00.000Z",
        updated_at: "2026-12-26T12:01:00.000Z",
      },
      "zh-CN",
    ),
    "—",
  );

  // 非进行中且有 started_at 返回耗时
  assert.equal(
    formatTaskDuration(
      {
        state: "failed",
        started_at: "2026-12-26T12:00:00.000Z",
        updated_at: "2026-12-26T12:00:04.200Z",
      },
      "zh-CN",
    ),
    "4.2 秒",
  );
  assert.equal(
    formatTaskDuration(
      {
        state: "success",
        started_at: "2026-12-26T12:05:00.000Z",
        updated_at: "2026-12-26T12:00:00.000Z",
      },
      "zh-CN",
    ),
    "未知",
  );
});

test("formatTaskSummary: 不重复标题、不直出 repo/trace_id", () => {
  const gib = 1024 * 1024 * 1024;
  assert.equal(
    formatTaskSummary(
      makeOp({ state: "running", progress: 1.2 * gib, total: 4.6 * gib }),
      "zh-CN",
    ),
    "1.2 GiB / 4.6 GiB",
  );
  assert.equal(
    formatTaskSummary(
      makeOp({ state: "running", step: "verifying", progress: 0, total: 0 }),
      "zh-CN",
    ),
    "正在校验完整性",
  );
  assert.equal(
    formatTaskSummary(
      makeOp({
        kind: "update",
        state: "success",
        step: "already_current",
        asset_id: "0.2.12",
      }),
      "zh-CN",
    ),
    "已是最新版本 v0.2.12",
  );
  assert.equal(
    formatTaskSummary(
      makeOp({
        kind: "glossary_curate",
        state: "success",
        step: "no_new_cache",
      }),
      "zh-CN",
    ),
    "无新缓存，无需整理",
  );
  assert.equal(
    formatTaskSummary(
      makeOp({
        kind: "glossary_curate",
        state: "success",
        step: "ready",
        detail: "术语整理已完成。",
        repository: "org/private-repo",
      }),
      "zh-CN",
    ),
    "已完成",
  );
  const failedText = formatTaskSummary(
    makeOp({
      state: "failed",
      error: "networkError",
      repository: "org/private-repo",
      trace_id: "trace-secret-123",
    }),
    "zh-CN",
  );
  assert.ok(!failedText.includes("org/private-repo"));
  assert.ok(!failedText.includes("trace-secret-123"));
  assert.ok(failedText.length > 0);
});

test("taskTargetDestination & matchesTaskSearch: 本地模型子路径与搜索", () => {
  assert.deepEqual(taskTargetDestination({ kind: "install" }, "zh-CN"), {
    route: "local-models",
    subPath: "models",
    label: "去本地模型",
  });
  assert.deepEqual(taskTargetDestination({ kind: "prepare" }, "zh-CN"), {
    route: "local-models",
    subPath: "instances",
    label: "去本地模型",
  });
  assert.deepEqual(taskTargetDestination({ kind: "glossary_curate" }, "zh-CN"), {
    route: "glossary",
    subPath: undefined,
    label: "去词库与术语",
  });
  assert.deepEqual(taskTargetDestination({ kind: "update" }, "zh-CN"), {
    route: "settings",
    subPath: undefined,
    label: "去设置",
  });

  const op = makeOp({ kind: "install", asset_id: "HY-MT1.5-7B.gguf", state: "running" });
  assert.equal(matchesTaskSearch(op, "hy-mt1.5", "zh-CN"), true);
  assert.equal(matchesTaskSearch(op, "trace-secret", "zh-CN"), false);
});

test("highlightLogLines: 大小写不敏感、正则特殊字符按字面匹配、空关键词全显示", () => {
  // 负向："a.b" 搜 "." 只命中字面点，不命中 a/b 或 cxb
  const dot = highlightLogLines("a.b\ncxb", ".");
  assert.deepEqual(dot, [
    {
      lineNo: 1,
      parts: [
        { text: "a", hit: false },
        { text: ".", hit: true },
        { text: "b", hit: false },
      ],
    },
  ]);

  // 大小写不敏感且保留原文大小写
  const ci = highlightLogLines("INFO Foo\ndebug ok\nWARN fOO bar", "foo");
  assert.deepEqual(ci, [
    {
      lineNo: 1,
      parts: [
        { text: "INFO ", hit: false },
        { text: "Foo", hit: true },
      ],
    },
    {
      lineNo: 3,
      parts: [
        { text: "WARN ", hit: false },
        { text: "fOO", hit: true },
        { text: " bar", hit: false },
      ],
    },
  ]);

  // 多个正则特殊字符按字面匹配
  const special = highlightLogLines("err [a+b]*(c)?^$\\", "[a+b]*(c)?^$\\");
  assert.equal(special.length, 1);
  assert.deepEqual(special[0].parts, [
    { text: "err ", hit: false },
    { text: "[a+b]*(c)?^$\\", hit: true },
  ]);

  // 空关键词全显示（去除末尾单个换行造成的空行）
  const empty = highlightLogLines("line1\nline2\n", "");
  assert.deepEqual(empty, [
    { lineNo: 1, parts: [{ text: "line1", hit: false }] },
    { lineNo: 2, parts: [{ text: "line2", hit: false }] },
  ]);
});

test("buildLogView: 超过 2000 行只渲染末尾 2000 行并保留原始行号", () => {
  const rows = Array.from({ length: MAX_LOG_LINES + 150 }, (_, i) => `row-${i + 1}`);
  const text = rows.join("\n");
  const all = buildLogView(text, "", "all");
  assert.equal(all.truncated, true);
  assert.equal(all.totalLines, MAX_LOG_LINES + 150);
  assert.equal(all.lines.length, MAX_LOG_LINES);
  assert.equal(all.lines[0].lineNo, 151);
  assert.equal(all.lines[all.lines.length - 1].lineNo, MAX_LOG_LINES + 150);

  const matched = buildLogView("a\nMATCH 1\nb\nMATCH 2", "match", "all");
  assert.equal(matched.matchCount, 2);
  assert.equal(matched.lines.length, 4);
  assert.equal(matched.truncated, false);
});

test("humanizeDiagnosticsKey & summarizeDiagnosticsPack: 已知键翻人话，未知键原样保留", () => {
  assert.equal(humanizeDiagnosticsKey("version", "zh-CN"), "版本信息");
  assert.equal(humanizeDiagnosticsKey("logs", "zh-CN"), "最近运行日志（已脱敏）");
  assert.equal(humanizeDiagnosticsKey("future_custom_key", "zh-CN"), "future_custom_key");
  assert.equal(humanizeDiagnosticsKey("channels", "en"), "Channels (keys removed)");

  const pack = summarizeDiagnosticsPack(
    { version: "0.2.12", logs: "hello", custom_field: { ok: true } },
    "zh-CN",
  );
  assert.equal(pack.items.length, 3);
  assert.equal(pack.items[0].label, "版本信息");
  assert.equal(pack.items[0].bytes, JSON.stringify("0.2.12").length);
  assert.equal(pack.items[2].label, "custom_field");
  assert.ok(pack.totalBytes > 0);
});
