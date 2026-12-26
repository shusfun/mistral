import { normalizeUiLang } from "./errors";

export type FormatLang = "zh" | "en";

const KIB = 1024;
const MIB = KIB * 1024;
const GIB = MIB * 1024;
const TIB = GIB * 1024;

function resolveLang(lang?: string | null): FormatLang {
  return normalizeUiLang(lang) === "en" ? "en" : "zh";
}

function unknownLabel(lang?: string | null): string {
  return resolveLang(lang) === "en" ? "Unknown" : "未知";
}

function neverLabel(lang?: string | null): string {
  return resolveLang(lang) === "en" ? "Never" : "从未";
}

function trimFixed(value: number, digits: number): string {
  const fixed = value.toFixed(digits);
  if (!fixed.includes(".")) return fixed;
  return fixed.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
}

function parseTimestamp(
  input: string | number | Date | null | undefined,
): { kind: "empty" } | { kind: "invalid" } | { kind: "ok"; ms: number } {
  if (input === null || input === undefined) {
    return { kind: "empty" };
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return { kind: "empty" };
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? { kind: "ok", ms } : { kind: "invalid" };
  }
  if (input instanceof Date) {
    const ms = input.getTime();
    return Number.isFinite(ms) ? { kind: "ok", ms } : { kind: "invalid" };
  }
  if (typeof input === "number") {
    return Number.isFinite(input) ? { kind: "ok", ms: input } : { kind: "invalid" };
  }
  return { kind: "invalid" };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatUtcOffset(date: Date): string {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  return `UTC${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

export function formatAbsolute(
  iso: string | number | Date | null | undefined,
  lang?: string | null,
  opts?: { withZone?: boolean; dateOnly?: boolean },
): string {
  const parsed = parseTimestamp(iso);
  if (parsed.kind !== "ok") {
    return unknownLabel(lang);
  }
  const date = new Date(parsed.ms);
  const datePart = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const base = opts?.dateOnly
    ? datePart
    : `${datePart} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  return opts?.withZone ? `${base} (${formatUtcOffset(date)})` : base;
}

export function formatRelative(
  iso: string | number | Date | null | undefined,
  lang?: string | null,
  now = Date.now(),
): string {
  const parsed = parseTimestamp(iso);
  if (parsed.kind === "empty") {
    return neverLabel(lang);
  }
  if (parsed.kind === "invalid" || !Number.isFinite(now)) {
    return unknownLabel(lang);
  }
  const isEn = resolveLang(lang) === "en";
  const diffSec = Math.round((now - parsed.ms) / 1000);
  const absSec = Math.abs(diffSec);
  if (absSec < 45) {
    return isEn ? "Just now" : "刚刚";
  }
  const isFuture = diffSec < 0;
  const minutes = Math.max(1, Math.round(absSec / 60));
  if (minutes < 60) {
    if (isFuture) return isEn ? `in ${minutes} min` : `${minutes} 分钟后`;
    return isEn ? `${minutes} min ago` : `${minutes} 分钟前`;
  }
  const hours = Math.max(1, Math.round(minutes / 60));
  if (hours < 24) {
    if (isFuture) return isEn ? `in ${hours} h` : `${hours} 小时后`;
    return isEn ? `${hours} h ago` : `${hours} 小时前`;
  }
  const days = Math.max(1, Math.round(hours / 24));
  if (days < 30) {
    if (isFuture) return isEn ? `in ${days} d` : `${days} 天后`;
    return isEn ? `${days} d ago` : `${days} 天前`;
  }
  return formatAbsolute(parsed.ms, lang, { dateOnly: true });
}

export function formatRelativeTitle(
  iso: string | number | Date | null | undefined,
  lang?: string | null,
): string {
  return formatAbsolute(iso, lang, { withZone: true });
}

export function formatDuration(
  ms: number | null | undefined,
  lang?: string | null,
): string {
  const isEn = resolveLang(lang) === "en";
  if (ms === null || ms === undefined || typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    return isEn ? "Unknown" : "未知";
  }
  if (ms === 0) {
    return "0 ms";
  }
  if (ms < 1000) {
    const roundedMs = Math.round(ms);
    if (roundedMs < 1000) {
      return `${roundedMs} ms`;
    }
  }
  if (ms < 60_000) {
    const secRounded = Math.round((ms / 1000) * 10) / 10;
    if (secRounded < 60) {
      const text = trimFixed(secRounded, 1);
      return isEn ? `${text} s` : `${text} 秒`;
    }
  }
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 3600) {
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    if (secs === 0) return isEn ? `${mins} min` : `${mins} 分`;
    return isEn ? `${mins} min ${secs} s` : `${mins} 分 ${secs} 秒`;
  }
  const totalMinutes = Math.round(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (mins === 0) return isEn ? `${hours} h` : `${hours} 小时`;
  return isEn ? `${hours} h ${mins} min` : `${hours} 小时 ${mins} 分`;
}

export function formatBytes(
  bytes: number | null | undefined,
  lang?: string | null,
): string {
  if (
    bytes === null ||
    bytes === undefined ||
    typeof bytes !== "number" ||
    !Number.isFinite(bytes) ||
    bytes < 0
  ) {
    return unknownLabel(lang);
  }
  if (bytes < KIB) {
    const rounded = Math.round(bytes);
    if (rounded < KIB) return `${rounded} B`;
  }
  if (bytes >= TIB) {
    return `${trimFixed(bytes / TIB, 2)} TiB`;
  }
  if (bytes >= GIB) {
    return `${trimFixed(bytes / GIB, 2)} GiB`;
  }
  if (bytes >= MIB) {
    return `${trimFixed(bytes / MIB, 1)} MiB`;
  }
  return `${trimFixed(bytes / KIB, 1)} KiB`;
}

export function formatPercent(
  ratio: number | null | undefined,
  lang?: string | null,
  opts?: { digits?: number },
): string {
  if (
    ratio === null ||
    ratio === undefined ||
    typeof ratio !== "number" ||
    !Number.isFinite(ratio)
  ) {
    return unknownLabel(lang);
  }
  if (ratio === 0) return "0%";
  if (ratio === 1) return "100%";

  const digits =
    opts?.digits !== undefined && Number.isInteger(opts.digits) && opts.digits >= 0
      ? opts.digits
      : 1;
  const threshold = Math.pow(10, -(digits + 2));
  const stepLabel = digits === 0 ? "1" : `0.${"0".repeat(digits - 1)}1`;
  const hiLabel = digits === 0 ? "99" : `99.${"9".repeat(digits)}`;

  if (ratio > 0 && ratio < threshold) {
    return `<${stepLabel}%`;
  }
  if (ratio > 1 - threshold && ratio < 1) {
    return `>${hiLabel}%`;
  }
  return `${trimFixed(ratio * 100, digits)}%`;
}

export function formatCount(
  n: number | null | undefined,
  lang?: string | null,
): string {
  const isEn = resolveLang(lang) === "en";
  if (n === null || n === undefined || typeof n !== "number" || !Number.isFinite(n)) {
    return isEn ? "Unknown" : "未知";
  }
  return n.toLocaleString(isEn ? "en-US" : "zh-CN");
}
