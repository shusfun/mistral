import { resolveError } from "@shared/design-system/errors";
import { formatDuration } from "@shared/design-system/format";
import type { ChannelView } from "./llm-types";
import type { ClientStatsView, RouteStatsView, StatsResponse, StatsWindow } from "./types";

// 与 web/src/components/PairingDialog.tsx:16-18 的 clientTypeLabel 保持一致，避免纯逻辑模块引入 JSX。
function pairedClientTypeLabel(type: string | undefined, en: boolean): string {
  return type === "t3_powertools" ? "T3 PowerTools" : en ? "Browser extension" : "浏览器扩展";
}

export const STATS_WINDOWS: readonly StatsWindow[] = ["today", "1h", "24h"];

export function formatStatsClientName(
  client: Pick<ClientStatsView, "client_type" | "client_id" | "display_name">,
  en: boolean,
): string {
  const custom = (client.display_name || "").trim();
  switch (client.client_type) {
    case "t3_powertools":
    case "browser_extension":
      if (custom && custom !== "unknown" && custom !== client.client_type) {
        return custom;
      }
      return pairedClientTypeLabel(client.client_type, en);
    case "manager":
      return en ? "Manager" : "管理台";
    case "api":
      return en ? "OpenAI-compatible API" : "OpenAI 兼容 API";
    case "glossary_curate":
      return en ? "Glossary curation" : "术语整理";
    case "other":
      return en ? "Other clients" : "其他客户端";
    default:
      return en ? "Unknown client" : "未知客户端";
  }
}

const BUILTIN_STATS_ROUTE_IDS = new Set([
  "local",
  "cache",
  "cache-template",
  "term",
  "verbatim",
  "other",
]);

export function isDeletedStatsRoute(
  routeId: string,
  channels?: readonly Pick<ChannelView, "id" | "label">[],
): boolean {
  if (!channels || !routeId || BUILTIN_STATS_ROUTE_IDS.has(routeId)) return false;
  return !channels.some((c) => c.id === routeId && Boolean(c.label?.trim()));
}

export function formatStatsRouteName(
  routeId: string,
  routeLabel: string | undefined,
  en: boolean,
  channels?: readonly Pick<ChannelView, "id" | "label">[],
): string {
  switch (routeId) {
    case "local":
      return en ? "Local model" : "本地模型";
    case "cache":
      return en ? "Cache hit" : "缓存命中";
    case "cache-template":
      return en ? "Cache (template)" : "缓存（模板）";
    case "term":
      return en ? "Kept original" : "保留原文";
    case "verbatim":
      return en ? "Code kept" : "代码块原样";
    case "other":
      return en ? "Other" : "其他";
    default: {
      if (channels !== undefined) {
        const matched = channels.find((c) => c.id === routeId);
        if (matched?.label?.trim()) return matched.label.trim();
        if (!routeId) return en ? "Unknown" : "未知";
        return en ? "Deleted channel" : "已删除的渠道";
      }
      return (routeLabel || "").trim() || routeId || (en ? "Unknown" : "未知");
    }
  }
}

export function formatStatsRate(rate: number | null | undefined, en: boolean): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) {
    return en ? "Unknown" : "未知";
  }
  const pct = Math.max(0, Math.min(100, rate * 100));
  if (pct === 100 || pct === 0) return `${pct.toFixed(0)}%`;
  return `${pct.toFixed(1)}%`;
}

export function formatStatsDuration(ms: number | null | undefined): string {
  return formatDuration(ms);
}

/** 翻译统计耗时：请求数为 0 或 p50 为 0/空/非有限值时显示「—」。 */
export function formatStatsLatency(
  row: { request_count?: number; p50_ms?: number | null },
  lang: "zh-CN" | "en",
): string {
  if (row.request_count === 0) return "—";
  if (typeof row.p50_ms !== "number" || !Number.isFinite(row.p50_ms) || row.p50_ms <= 0) {
    return "—";
  }
  return formatDuration(row.p50_ms, lang);
}

/** 翻译统计一般/较慢耗时对：无有效 p50 或请求数为 0 时显示「—」。 */
export function formatStatsLatencyPair(
  row: { request_count?: number; p50_ms?: number | null; p95_ms?: number | null },
  lang: "zh-CN" | "en",
): string {
  const p50 = formatStatsLatency(row, lang);
  if (p50 === "—") return "—";
  const p95 =
    typeof row.p95_ms === "number" && Number.isFinite(row.p95_ms) && row.p95_ms > 0
      ? formatDuration(row.p95_ms, lang)
      : "—";
  return `${p50} / ${p95}`;
}

export function formatStatsEmptyMessage(window: StatsWindow, en: boolean): string {
  switch (window) {
    case "1h":
      return en ? "No translation requests in the last hour" : "最近 1 小时还没有翻译请求";
    case "24h":
      return en ? "No translation requests in the last 24 hours" : "最近 24 小时还没有翻译请求";
    case "48h":
      return en ? "No translation requests in the last 48 hours" : "最近 48 小时还没有翻译请求";
    default:
      return en ? "No translation requests today" : "今天还没有翻译请求";
  }
}

export function formatStatsErrorLabel(code: string, lang: "zh-CN" | "en"): string {
  if (code === "other") {
    return lang === "en" ? "Other" : "其他原因";
  }
  const resolved = resolveError(code, lang);
  return resolved.message;
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

const NON_REAL_ROUTE_IDS = new Set(["cache", "cache-template", "term", "verbatim"]);

export function isNonSegmentRequestRow(
  row: { total_segments: number; request_count?: number },
): boolean {
  return row.total_segments === 0 && (row.request_count ?? 0) > 0;
}

/**
 * 与后端 stats.go 一致的确定性路由排序与主模型优先级：
 * (success_count + failure_count DESC, request_count DESC, total_segments DESC, route_id ASC, model ASC)
 */
export function sortRouteStats(routes: readonly RouteStatsView[]): RouteStatsView[] {
  return [...routes].sort((a, b) => {
    const aActive = (a.success_count || 0) + (a.failure_count || 0);
    const bActive = (b.success_count || 0) + (b.failure_count || 0);
    if (bActive !== aActive) return bActive - aActive;
    const aReq = typeof a.request_count === "number" && Number.isFinite(a.request_count) ? a.request_count : 0;
    const bReq = typeof b.request_count === "number" && Number.isFinite(b.request_count) ? b.request_count : 0;
    if (bReq !== aReq) return bReq - aReq;
    if (b.total_segments !== a.total_segments) return b.total_segments - a.total_segments;
    const routeCmp = compareAscii(a.route_id || "", b.route_id || "");
    if (routeCmp !== 0) return routeCmp;
    return compareAscii(a.model || "", b.model || "");
  });
}

export function pickPrimaryRoute(routes: readonly RouteStatsView[]): RouteStatsView | null {
  if (!routes || routes.length === 0) return null;
  const sorted = sortRouteStats(routes);
  const real = sorted.find((r) => !NON_REAL_ROUTE_IDS.has(r.route_id));
  return real || sorted[0] || null;
}

export function sortClientStats(clients: readonly ClientStatsView[]): ClientStatsView[] {
  return [...clients].sort((a, b) => {
    if (b.total_segments !== a.total_segments) {
      return b.total_segments - a.total_segments;
    }
    const aReq = typeof a.request_count === "number" && Number.isFinite(a.request_count) ? a.request_count : 0;
    const bReq = typeof b.request_count === "number" && Number.isFinite(b.request_count) ? b.request_count : 0;
    if (bReq !== aReq) {
      return bReq - aReq;
    }
    return a.client_key.localeCompare(b.client_key);
  });
}

export interface StatsWindowSummary {
  hasData: boolean;
  totalSegments: number;
  totalRequests: number | null;
  totalSuccess: number;
  totalFailure: number;
  totalCacheHits: number;
  totalFallbacks: number;
  totalTermMissed: number;
  totalChars: number;
}

export function summarizeStatsWindow(resp: StatsResponse | null | undefined): StatsWindowSummary {
  const empty: StatsWindowSummary = {
    hasData: false,
    totalSegments: 0,
    totalRequests: null,
    totalSuccess: 0,
    totalFailure: 0,
    totalCacheHits: 0,
    totalFallbacks: 0,
    totalTermMissed: 0,
    totalChars: 0,
  };
  if (!resp || !Array.isArray(resp.clients) || resp.clients.length === 0) {
    return empty;
  }
  let totalSuccess = 0;
  let totalFailure = 0;
  let totalCacheHits = 0;
  let totalFallbacks = 0;
  let totalTermMissed = 0;
  let totalChars = 0;
  let sumRequests = 0;
  let hasClientRequests = false;
  for (const c of resp.clients) {
    totalSuccess += c.success_count || 0;
    totalFailure += c.failure_count || 0;
    totalCacheHits += c.cache_hits || 0;
    totalFallbacks += c.fallback_count || 0;
    totalTermMissed += c.term_missed || 0;
    totalChars += c.chars || 0;
    if (typeof c.request_count === "number" && Number.isFinite(c.request_count)) {
      hasClientRequests = true;
      sumRequests += c.request_count;
    }
  }
  const totalRequests =
    typeof resp.total_requests === "number" && Number.isFinite(resp.total_requests)
      ? resp.total_requests
      : hasClientRequests
        ? sumRequests
        : null;
  if (resp.total_segments <= 0 && (totalRequests ?? 0) <= 0) {
    return empty;
  }
  return {
    hasData: true,
    totalSegments: resp.total_segments,
    totalRequests,
    totalSuccess,
    totalFailure,
    totalCacheHits,
    totalFallbacks,
    totalTermMissed,
    totalChars,
  };
}
