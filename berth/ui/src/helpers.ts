import type { ExtBadgeTone, ExtBannerError, ExtLogEntryInput, ExtToastTone } from "@berth/ui-sdk";

export type NotifyToast = (message: string, tone?: ExtToastTone) => void;

const LOG_TS_PREFIX_RE =
  /^(?:\[)?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:\])?\s+/;
const LOG_STDERR_RE = /\b(?:error|err|fail(?:ed|ure)?|fatal|panic|stderr)\b|\[(?:error|err|fail|fatal|panic|stderr)\]/i;
const LOG_SYSTEM_RE = /\[(?:system|berth|mistral)\]/i;

export function parseLogLines(lines: readonly string[]): ExtLogEntryInput[] {
  return lines.map((raw, index) => {
    const match = LOG_TS_PREFIX_RE.exec(raw);
    const ts = match?.[1];
    const body = match ? raw.slice(match[0].length) : raw;
    const text = body.length > 0 ? body : raw;
    const stream = LOG_STDERR_RE.test(raw) ? "stderr" : LOG_SYSTEM_RE.test(raw) ? "system" : "stdout";
    return ts !== undefined ? { seq: index + 1, ts, stream, text } : { seq: index + 1, stream, text };
  });
}
import { TARGET_LANGUAGE_CODES } from "./contract.gen";
import type { TranslateFn } from "./i18n";

export const TARGET_LANGUAGES: ReadonlyArray<{ value: string; label: string }> =
  TARGET_LANGUAGE_CODES.map((code) => ({ value: code, label: code }));

export function getLanguageLabel(code: string | undefined, t: TranslateFn): string {
  switch (code) {
    case "auto":
    case "":
      return t("lang.auto");
    case "zh-CN":
      return t("lang.zhCN");
    case "zh-TW":
      return t("lang.zhTW");
    case "en":
    case "en-US":
      return t("lang.en");
    case "ja":
      return t("lang.ja");
    case "ko":
      return t("lang.ko");
    default:
      return code || t("common.none");
  }
}

export function getTargetLanguageOptions(t: TranslateFn): Array<{ value: string; label: string }> {
  return TARGET_LANGUAGE_CODES.map((code) => ({
    value: code,
    label: getLanguageLabel(code, t),
  }));
}

export function formatBytes(bytes: number | undefined | null): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 100 || idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`;
}

export function formatPercent(ratio: number | null | undefined): string {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) {
    return "—";
  }
  return `${Math.round(ratio * 100)}%`;
}

export function formatTimestamp(ts: string | number | undefined | null): string {
  if (!ts) return "—";
  const d = typeof ts === "number" ? new Date(ts < 1e12 ? ts * 1000 : ts) : new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toLocaleString();
}

export function parsePositiveInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function parseNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function parseOptionalFloat(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

export function splitNonEmptyLines(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function parseGlossaryImportText(
  raw: string,
): Array<{ en: string; translation: string; keep_original?: boolean }> {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) return [];
    const out: Array<{ en: string; translation: string; keep_original?: boolean }> = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const en = typeof rec.en === "string" ? rec.en.trim() : "";
      const translation = typeof rec.translation === "string" ? rec.translation.trim() : "";
      const keepOriginal = Boolean(rec.keep_original);
      if (en && (translation || keepOriginal)) {
        out.push({ en, translation, keep_original: keepOriginal });
      }
    }
    return out;
  }
  const out: Array<{ en: string; translation: string; keep_original?: boolean }> = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const row = line.trim();
    if (!row) continue;
    const sep = row.includes("\t") ? "\t" : ",";
    const parts = row.split(sep);
    const en = (parts[0] ?? "").trim();
    const translation = parts.slice(1).join(sep).trim();
    if (!en) continue;
    out.push({
      en,
      translation: translation || en,
      keep_original: !translation || translation === en,
    });
  }
  return out;
}

export function routeTone(state: string | undefined): ExtBadgeTone {
  switch ((state ?? "").trim().toLowerCase()) {
    case "ok":
    case "healthy":
    case "running":
    case "ready":
    case "active":
    case "success":
    case "done":
      return "ok";
    case "degraded":
    case "warming":
    case "cooldown":
    case "half_open":
    case "starting":
    case "pending":
    case "pending_restart":
      return "warn";
    case "unhealthy":
    case "failed":
    case "error":
    case "revoked":
      return "danger";
    case "disabled":
    case "stopped":
    case "idle":
    default:
      return "neutral";
  }
}

export function statusLabel(state: string | undefined, t: TranslateFn): string {
  const raw = (state ?? "").trim();
  switch (raw.toLowerCase()) {
    case "ok":
    case "healthy":
      return t("status.healthy");
    case "running":
      return t("status.running");
    case "ready":
      return t("status.ready");
    case "active":
      return t("status.active");
    case "success":
      return t("status.success");
    case "done":
      return t("status.done");
    case "degraded":
      return t("status.degraded");
    case "warming":
      return t("status.warming");
    case "cooldown":
      return t("status.cooldown");
    case "half_open":
      return t("status.halfOpen");
    case "starting":
      return t("status.starting");
    case "pending":
      return t("status.pending");
    case "pending_restart":
      return t("status.pendingRestart");
    case "unhealthy":
      return t("status.unhealthy");
    case "failed":
      return t("status.failed");
    case "error":
      return t("status.error");
    case "revoked":
      return t("status.revoked");
    case "disabled":
      return t("common.disabled");
    case "idle":
      return t("status.idle");
    case "stopped":
    case "":
      return t("status.stopped");
    default:
      return raw;
  }
}

export function isServiceOfflineError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as Record<string, unknown>;
  const data = rec.data && typeof rec.data === "object" ? (rec.data as Record<string, unknown>) : null;
  const reason =
    (typeof rec.reason === "string" && rec.reason) ||
    (data && typeof data.reason === "string" && data.reason) ||
    (data && typeof data.error === "string" && data.error) ||
    (typeof rec.message === "string" && rec.message) ||
    "";
  return reason === "service_not_running" || reason === "service_unreachable";
}

export function extractErrorMessage(err: unknown, t: TranslateFn): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const data = rec.data && typeof rec.data === "object" ? (rec.data as Record<string, unknown>) : null;
    const reason =
      (typeof rec.reason === "string" && rec.reason) ||
      (data && typeof data.reason === "string" && data.reason) ||
      (data && typeof data.error === "string" && data.error) ||
      (typeof rec.message === "string" && rec.message) ||
      "";
    if (reason === "service_not_running") return t("err.serviceNotRunning");
    if (reason === "service_unreachable") return t("err.serviceUnreachable");
    if (reason === "admin_token_unavailable" || reason === "invalid_token") return t("err.auth");
    if (reason === "timeout" || reason === "request_timeout_or_cancelled") return t("err.timeout");
    if (reason === "response_too_large") return t("err.tooLarge");
    if (reason === "too_many_requests") return t("err.rateLimited");
    const detail = data && typeof data.detail === "string" ? `${reason}: ${data.detail}` : reason;
    if (detail) return t("err.generic", { detail });
  }
  return t("err.generic", { detail: "unknown_error" });
}

export function toBannerError(err: unknown, t: TranslateFn): ExtBannerError {
  const message = extractErrorMessage(err, t);
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const code = typeof rec.code === "string" ? rec.code : "";
    if (code === "network_error" || code === "service_unavailable") {
      return { kind: "network", message };
    }
    if (code === "permission_denied" || code === "blocked") {
      return { kind: "blocked", message };
    }
  }
  return { kind: "business", message };
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text || typeof navigator === "undefined" || !navigator.clipboard) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
