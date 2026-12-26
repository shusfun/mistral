import { normalizeUiLang } from "@shared/design-system/errors";
import type { StatusState } from "../../ui/status-text";
import {
  MAX_LOG_LINES,
  splitLogLines,
  type LogFilterMode,
  type TasksTabKey,
} from "./tasks-view";

export type LogLevel = "error" | "warn" | "info" | "debug" | "unknown";

export interface ParsedLogLine {
  time: string;
  level: LogLevel;
  message: string;
  details: Record<string, string>;
}

export interface LogLinePart {
  text: string;
  hit: boolean;
}

export interface ReadableLogLine {
  lineNo: number;
  raw: string;
  parsed: ParsedLogLine;
  rawTime?: string;
  messageParts: LogLinePart[];
  detailEntries: Array<[string, string]>;
  matched: boolean;
  detailHit: boolean;
}

export interface ReadableLogViewResult {
  lines: ReadableLogLine[];
  totalLines: number;
  matchCount: number;
  unfilteredMatchCount: number;
  hiddenByLevel: number;
  truncated: boolean;
}

export interface LogEmptyState {
  text: string;
  showAllAction: boolean;
}

const MISSING = "—";

/**
 * 解析任务页路由子路径：`logs` → 运行日志；`logs/<过滤词>` → 运行日志并预填搜索。
 * 注意：`parseHashRoute` 已对子路径做过一次 `decodeURIComponent`，此处不再二次解码。
 */
export function parseTasksSubPath(subPath?: string | null): {
  tab: TasksTabKey;
  filter: string;
} {
  const cleaned = (subPath || "").trim().replace(/^\/+/, "");
  const lower = cleaned.toLowerCase();
  if (lower === "logs") {
    return { tab: "logs", filter: "" };
  }
  if (lower.startsWith("logs/")) {
    return { tab: "logs", filter: cleaned.slice("logs/".length).trim() };
  }
  return { tab: "tasks", filter: "" };
}

function normalizeLogLevel(raw: unknown): LogLevel {
  if (typeof raw !== "string") return "unknown";
  switch (raw.trim().toLowerCase()) {
    case "error":
    case "err":
    case "fatal":
    case "panic":
    case "critical":
      return "error";
    case "warn":
    case "warning":
      return "warn";
    case "info":
    case "information":
      return "info";
    case "debug":
    case "trace":
      return "debug";
    default:
      return "unknown";
  }
}

function stringifyDetailValue(value: unknown): string {
  if (value === null || value === undefined) return MISSING;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/**
 * 日志时间格式化（本地时间精确到秒）：与 now 同一本地自然日显示 HH:MM:SS，跨天时带 YYYY-MM-DD。
 */
export function formatLogTime(raw: unknown, _lang?: string | null, nowMs = Date.now()): string {
  if (raw === null || raw === undefined) return MISSING;
  if (typeof raw === "string" && !raw.trim()) return MISSING;
  if (typeof raw !== "string" && typeof raw !== "number") return MISSING;
  const ms = typeof raw === "number" ? raw : Date.parse(raw.trim());
  if (!Number.isFinite(ms)) return MISSING;
  const date = new Date(ms);
  const timePart = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  const ref = Number.isFinite(nowMs) ? new Date(nowMs) : null;
  if (ref && isSameLocalDay(date, ref)) {
    return timePart;
  }
  const datePart = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  return `${datePart} ${timePart}`;
}

/**
 * 将后端内部结构化事件名翻译为面向用户的文案；未知事件原样返回。
 */
export function humanizeLogEvent(
  eventName: string,
  rawError: unknown,
  lang?: string | null,
): { text: string; mapped: boolean } {
  const en = normalizeUiLang(lang) === "en";
  const hasError =
    rawError !== undefined &&
    rawError !== null &&
    !(typeof rawError === "string" && rawError.trim() === "");
  switch (eventName) {
    case "operation.start":
      return { text: en ? "Task started" : "任务开始", mapped: true };
    case "operation.end":
      return {
        text: hasError ? (en ? "Task failed" : "任务失败") : en ? "Task finished" : "任务结束",
        mapped: true,
      };
    case "runtime.start":
      return { text: en ? "Engine started" : "引擎启动", mapped: true };
    case "runtime.exit":
      return { text: en ? "Engine exited" : "引擎退出", mapped: true };
    case "runtime.ready":
      return { text: en ? "Engine ready" : "引擎就绪", mapped: true };
    case "runtime.first_probe":
      return { text: en ? "Engine first probe" : "引擎首次探测", mapped: true };
    default:
      return { text: eventName, mapped: false };
  }
}

/**
 * 将单行日志解析为结构化视图：JSON 对象提取 time/level/msg 与详情字段；
 * 非 JSON 或非法结构整行作为 message。
 */
export function parseLogLine(raw: string, lang?: string | null): ParsedLogLine {
  const text = typeof raw === "string" ? raw : "";
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) {
    return { time: MISSING, level: "unknown", message: text, details: {} };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { time: MISSING, level: "unknown", message: text, details: {} };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { time: MISSING, level: "unknown", message: text, details: {} };
  }

  const record = parsed as Record<string, unknown>;
  const time = formatLogTime(record.time, lang);
  const level = normalizeLogLevel(record.level);

  const hasMsg = Object.prototype.hasOwnProperty.call(record, "msg");
  const hasMessageFallback =
    !hasMsg && Object.prototype.hasOwnProperty.call(record, "message");
  const rawMessage = hasMsg ? record.msg : hasMessageFallback ? record.message : undefined;
  const rawMsgText =
    rawMessage === null || rawMessage === undefined
      ? ""
      : typeof rawMessage === "string"
        ? rawMessage
        : stringifyDetailValue(rawMessage);
  const humanized = rawMsgText
    ? humanizeLogEvent(rawMsgText, record.error, lang)
    : { text: "", mapped: false };
  const message = humanized.text;

  const details: Record<string, string> = {};
  if (humanized.mapped && !Object.prototype.hasOwnProperty.call(record, "event")) {
    details.event = rawMsgText;
  }
  for (const [key, value] of Object.entries(record)) {
    if (key === "time" || key === "msg" || key === "__proto__") continue;
    if (key === "message" && hasMessageFallback) continue;
    if (key === "level") {
      // 无法识别但非空的原始 level 值保留到详情里，避免丢信息
      if (level === "unknown" && typeof value === "string" && value.trim()) {
        details.level = value;
      }
      continue;
    }
    details[key] = stringifyDetailValue(value);
  }

  return { time, level, message, details };
}

export function isErrorOrWarnLevel(level: LogLevel): boolean {
  return level === "error" || level === "warn";
}

export function logLevelStatus(
  level: LogLevel,
  lang?: string | null,
): { state: StatusState; label: string } {
  const en = normalizeUiLang(lang) === "en";
  switch (level) {
    case "error":
      return { state: "fault", label: en ? "Error" : "错误" };
    case "warn":
      return { state: "attention", label: en ? "Warn" : "警告" };
    case "info":
      return { state: "queued", label: en ? "Info" : "信息" };
    case "debug":
      return { state: "off", label: en ? "Debug" : "调试" };
    default:
      return { state: "off", label: MISSING };
  }
}

export function buildHighlightParts(text: string, needle: string): { parts: LogLinePart[]; hit: boolean } {
  if (!needle) {
    return { parts: [{ text, hit: false }], hit: false };
  }
  const lowerNeedle = needle.toLowerCase();
  const needleLen = lowerNeedle.length;
  if (needleLen === 0) {
    return { parts: [{ text, hit: false }], hit: false };
  }
  const lowerText = text.toLowerCase();
  if (lowerText.length === text.length) {
    const parts: LogLinePart[] = [];
    let cursor = 0;
    let found = false;
    while (cursor < text.length) {
      const idx = lowerText.indexOf(lowerNeedle, cursor);
      if (idx === -1) {
        parts.push({ text: text.slice(cursor), hit: false });
        break;
      }
      found = true;
      if (idx > cursor) {
        parts.push({ text: text.slice(cursor, idx), hit: false });
      }
      const nextCursor = idx + needleLen;
      parts.push({ text: text.slice(idx, nextCursor), hit: true });
      cursor = Math.max(nextCursor, cursor + 1);
    }
    if (!found) {
      return { parts: [{ text, hit: false }], hit: false };
    }
    return { parts, hit: true };
  }
  if (lowerText.includes(lowerNeedle)) {
    return { parts: [{ text, hit: true }], hit: true };
  }
  return { parts: [{ text, hit: false }], hit: false };
}

function extractRawTime(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (typeof parsed.time === "string" && parsed.time.trim()) {
        return parsed.time;
      }
    }
  } catch {
    // 忽略非 JSON 行
  }
  return undefined;
}

export function describeLogEmptyState({
  total,
  matched,
  levelFiltered,
  query,
  lang,
}: {
  total: number;
  matched: number;
  levelFiltered: boolean;
  query: string;
  lang?: string | null;
}): LogEmptyState {
  const en = normalizeUiLang(lang) === "en";
  const q = query.trim();
  if (total <= 0) {
    return {
      text: en ? "No log entries recorded yet." : "暂无日志记录",
      showAllAction: false,
    };
  }
  if (q) {
    if (levelFiltered && matched > 0) {
      return {
        text: en
          ? `Search "${q}" matched ${matched} line(s), 0 are errors or warnings.`
          : `搜索「${q}」命中 ${matched} 行，其中 0 行是错误或警告`,
        showAllAction: true,
      };
    }
    return {
      text: en ? `No log lines match "${q}".` : `没有匹配「${q}」的日志行`,
      showAllAction: false,
    };
  }
  if (levelFiltered) {
    return {
      text: en
        ? `No errors or warnings. ${total} line(s) hidden by "Errors & warnings only".`
        : `暂无错误或警告日志，有 ${total} 行被「只看错误和警告」隐藏`,
      showAllAction: true,
    };
  }
  return {
    text: en ? "No log entries recorded yet." : "暂无日志记录",
    showAllAction: false,
  };
}

export function buildReadableLogView(
  rawText: string,
  opts: {
    query: string;
    mode: LogFilterMode;
    onlyErrorWarn: boolean;
    lang?: string | null;
    maxLines?: number;
  },
): ReadableLogViewResult {
  const allLines = splitLogLines(rawText);
  const query = opts.query.trim();
  const lowerQuery = query.toLowerCase();
  let matchCount = 0;
  let unfilteredMatchCount = 0;
  let hiddenByLevel = 0;
  const filtered: ReadableLogLine[] = [];

  for (let i = 0; i < allLines.length; i += 1) {
    const raw = allLines[i];
    const parsed = parseLogLine(raw, opts.lang);
    const detailEntries = Object.entries(parsed.details);
    const { parts: messageParts, hit: msgHit } = buildHighlightParts(parsed.message, query);
    const rawHit = lowerQuery.length > 0 && raw.toLowerCase().includes(lowerQuery);
    const detailHit =
      lowerQuery.length > 0 &&
      detailEntries.some(
        ([k, v]) => k.toLowerCase().includes(lowerQuery) || v.toLowerCase().includes(lowerQuery),
      );
    const matched = query.length > 0 && (msgHit || rawHit || detailHit);

    if (matched) unfilteredMatchCount += 1;
    if (opts.onlyErrorWarn && !isErrorOrWarnLevel(parsed.level)) {
      hiddenByLevel += 1;
      continue;
    }

    if (!query) {
      filtered.push({
        lineNo: i + 1,
        raw,
        parsed,
        rawTime: extractRawTime(raw),
        messageParts,
        detailEntries,
        matched: false,
        detailHit: false,
      });
      continue;
    }

    if (matched) matchCount += 1;
    if (matched || opts.mode === "all") {
      filtered.push({
        lineNo: i + 1,
        raw,
        parsed,
        rawTime: extractRawTime(raw),
        messageParts,
        detailEntries,
        matched,
        detailHit,
      });
    }
  }

  const limit = opts.maxLines && opts.maxLines > 0 ? opts.maxLines : MAX_LOG_LINES;
  const truncated = filtered.length > limit;
  const visible = truncated ? filtered.slice(filtered.length - limit) : filtered;

  return {
    lines: visible,
    totalLines: allLines.length,
    matchCount: query ? matchCount : 0,
    unfilteredMatchCount: query ? unfilteredMatchCount : 0,
    hiddenByLevel,
    truncated,
  };
}
