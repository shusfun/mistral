import { normalizeUiLang } from "@shared/design-system/errors";
import { formatAbsolute } from "@shared/design-system/format";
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
}

export interface ReadableLogViewResult {
  lines: ReadableLogLine[];
  totalLines: number;
  matchCount: number;
  truncated: boolean;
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

function formatLogTime(raw: unknown, lang?: string | null): string {
  if (raw === null || raw === undefined) return MISSING;
  if (typeof raw === "string" && !raw.trim()) return MISSING;
  if (typeof raw !== "string" && typeof raw !== "number") return MISSING;
  return formatAbsolute(raw, lang);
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
  const message =
    rawMessage === null || rawMessage === undefined
      ? ""
      : typeof rawMessage === "string"
        ? rawMessage
        : stringifyDetailValue(rawMessage);

  const details: Record<string, string> = {};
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

function buildHighlightParts(text: string, needle: string): { parts: LogLinePart[]; hit: boolean } {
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
  const filtered: ReadableLogLine[] = [];

  for (let i = 0; i < allLines.length; i += 1) {
    const raw = allLines[i];
    const parsed = parseLogLine(raw, opts.lang);
    if (opts.onlyErrorWarn && !isErrorOrWarnLevel(parsed.level)) {
      continue;
    }

    const detailEntries = Object.entries(parsed.details);
    const { parts: messageParts, hit: msgHit } = buildHighlightParts(parsed.message, query);
    const rawHit = lowerQuery.length > 0 && raw.toLowerCase().includes(lowerQuery);
    const detailHit =
      lowerQuery.length > 0 &&
      detailEntries.some(
        ([k, v]) => k.toLowerCase().includes(lowerQuery) || v.toLowerCase().includes(lowerQuery),
      );
    const matched = query.length > 0 && (msgHit || rawHit || detailHit);

    if (!query) {
      filtered.push({
        lineNo: i + 1,
        raw,
        parsed,
        rawTime: extractRawTime(raw),
        messageParts,
        detailEntries,
        matched: false,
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
    truncated,
  };
}
