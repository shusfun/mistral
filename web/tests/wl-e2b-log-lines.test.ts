import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { formatAbsolute } from "../../shared/design-system/format";
import {
  buildReadableLogView,
  isErrorOrWarnLevel,
  logLevelStatus,
  parseLogLine,
  parseTasksSubPath,
} from "../src/pages/tasks/log-lines";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(HERE, "..");
const LOGS_TAB_PATH = path.join(WEB_ROOT, "src", "pages", "tasks", "LogsTab.tsx");

test("WL-E2b #7: parseTasksSubPath 解析标签与过滤词", () => {
  assert.deepEqual(parseTasksSubPath(""), { tab: "tasks", filter: "" });
  assert.deepEqual(parseTasksSubPath(undefined), { tab: "tasks", filter: "" });
  assert.deepEqual(parseTasksSubPath(null), { tab: "tasks", filter: "" });
  assert.deepEqual(parseTasksSubPath("tasks"), { tab: "tasks", filter: "" });
  assert.deepEqual(parseTasksSubPath("unknown"), { tab: "tasks", filter: "" });
  assert.deepEqual(parseTasksSubPath("logs"), { tab: "logs", filter: "" });
  assert.deepEqual(parseTasksSubPath("/logs"), { tab: "logs", filter: "" });
  assert.deepEqual(parseTasksSubPath("LOGS"), { tab: "logs", filter: "" });
  assert.deepEqual(parseTasksSubPath("logs/"), { tab: "logs", filter: "" });
  assert.deepEqual(parseTasksSubPath("logs/   "), { tab: "logs", filter: "" });
  assert.deepEqual(parseTasksSubPath("logs/engine"), { tab: "logs", filter: "engine" });
  assert.deepEqual(parseTasksSubPath("/LOGS/EngineError/sub"), {
    tab: "logs",
    filter: "EngineError/sub",
  });
  assert.deepEqual(parseTasksSubPath("logs/100% done"), {
    tab: "logs",
    filter: "100% done",
  });
});

test("WL-E2b #7: parseLogLine 解析 JSON 日志行并用 formatAbsolute 转本地时间", () => {
  const iso = "2026-12-27T01:02:03.456Z";
  const raw = JSON.stringify({
    time: iso,
    level: "ERROR",
    msg: "engine exited unexpectedly",
    source: { file: "internal/engine/proc.go", line: 88 },
    exit_code: 137,
    hash: "deadbeef",
    retryable: false,
    extra: null,
  });

  const parsed = parseLogLine(raw, "zh-CN");
  assert.equal(parsed.time, formatAbsolute(iso, "zh-CN"));
  assert.equal(parsed.level, "error");
  assert.equal(parsed.message, "engine exited unexpectedly");
  assert.deepEqual(parsed.details, {
    source: '{"file":"internal/engine/proc.go","line":88}',
    exit_code: "137",
    hash: "deadbeef",
    retryable: "false",
    extra: "—",
  });
});

test("WL-E2b #7: parseLogLine 处理非 JSON 行、缺 level、缺 time 与异常 JSON", () => {
  assert.deepEqual(parseLogLine("plain startup text", "zh-CN"), {
    time: "—",
    level: "unknown",
    message: "plain startup text",
    details: {},
  });
  assert.deepEqual(parseLogLine("", "zh-CN"), {
    time: "—",
    level: "unknown",
    message: "",
    details: {},
  });
  assert.deepEqual(parseLogLine("{broken json", "zh-CN"), {
    time: "—",
    level: "unknown",
    message: "{broken json",
    details: {},
  });
  assert.deepEqual(parseLogLine("[1,2,3]", "zh-CN"), {
    time: "—",
    level: "unknown",
    message: "[1,2,3]",
    details: {},
  });

  const missingLevelAndTime = parseLogLine(JSON.stringify({ msg: "hello world", fn: "run" }), "zh-CN");
  assert.deepEqual(missingLevelAndTime, {
    time: "—",
    level: "unknown",
    message: "hello world",
    details: { fn: "run" },
  });

  const fallbackMessage = parseLogLine(JSON.stringify({ level: "WARN", message: "disk low" }), "en");
  assert.equal(fallbackMessage.level, "warn");
  assert.equal(fallbackMessage.message, "disk low");
  assert.deepEqual(fallbackMessage.details, {});

  const weirdLevel = parseLogLine(JSON.stringify({ level: "CUSTOM", msg: "note" }), "zh-CN");
  assert.equal(weirdLevel.level, "unknown");
  assert.equal(weirdLevel.details.level, "CUSTOM");
});

test("WL-E2b #7: logLevelStatus 与 isErrorOrWarnLevel 语义映射", () => {
  assert.equal(logLevelStatus("error", "zh-CN").state, "fault");
  assert.equal(logLevelStatus("warn", "zh-CN").state, "attention");
  assert.ok(["off", "queued"].includes(logLevelStatus("info", "zh-CN").state));
  assert.equal(logLevelStatus("debug", "zh-CN").state, "off");
  assert.equal(logLevelStatus("unknown", "zh-CN").state, "off");

  assert.equal(isErrorOrWarnLevel("error"), true);
  assert.equal(isErrorOrWarnLevel("warn"), true);
  assert.equal(isErrorOrWarnLevel("info"), false);
  assert.equal(isErrorOrWarnLevel("debug"), false);
  assert.equal(isErrorOrWarnLevel("unknown"), false);
});

test("WL-E2b #7: buildReadableLogView 支持错误/警告过滤与关键字检索高亮", () => {
  const logs = [
    JSON.stringify({ time: "2026-12-27T01:00:00Z", level: "INFO", msg: "engine ready" }),
    JSON.stringify({ time: "2026-12-27T01:01:00Z", level: "WARN", msg: "engine slow", latency_ms: 920 }),
    JSON.stringify({ time: "2026-12-27T01:02:00Z", level: "ERROR", msg: "download failed", hash: "abc123" }),
    JSON.stringify({ time: "2026-12-27T01:03:00Z", level: "DEBUG", msg: "tick" }),
    "unstructured fallback line",
  ].join("\n");

  const ewOnly = buildReadableLogView(logs, {
    query: "",
    mode: "matched",
    onlyErrorWarn: true,
    lang: "zh-CN",
  });
  assert.equal(ewOnly.totalLines, 5);
  assert.equal(ewOnly.lines.length, 2);
  assert.deepEqual(
    ewOnly.lines.map((l) => l.parsed.level),
    ["warn", "error"],
  );

  const ewAndQuery = buildReadableLogView(logs, {
    query: "engine",
    mode: "matched",
    onlyErrorWarn: true,
    lang: "zh-CN",
  });
  assert.equal(ewAndQuery.matchCount, 1);
  assert.equal(ewAndQuery.lines.length, 1);
  assert.equal(ewAndQuery.lines[0].parsed.message, "engine slow");
  assert.ok(ewAndQuery.lines[0].messageParts.some((p) => p.hit && p.text === "engine"));

  // 细节字段也能命中搜索
  const detailMatch = buildReadableLogView(logs, {
    query: "abc123",
    mode: "matched",
    onlyErrorWarn: true,
    lang: "zh-CN",
  });
  assert.equal(detailMatch.matchCount, 1);
  assert.equal(detailMatch.lines[0].parsed.message, "download failed");

  // mode="all" 时显示错误警告全部行，但仅计命中数
  const showAll = buildReadableLogView(logs, {
    query: "engine",
    mode: "all",
    onlyErrorWarn: true,
    lang: "zh-CN",
  });
  assert.equal(showAll.matchCount, 1);
  assert.equal(showAll.lines.length, 2);
});

test("WL-E2b #7 误判核验: LogsTab 搜索占位已使用全角省略号…", () => {
  const src = fs.readFileSync(LOGS_TAB_PATH, "utf8");
  assert.match(src, /placeholder=\{en \? "Search logs…" : "搜索日志内容…"\}/);
  assert.doesNotMatch(src, /搜索日志内容\.\.\./);
});
