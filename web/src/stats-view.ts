import { resolveError } from "@shared/design-system/errors";
import type { ClientStatsView, StatsResponse, StatsWindow } from "./types";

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
      return en ? "Workbench" : "管理台工作台";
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

export function formatStatsRouteName(
  routeId: string,
  routeLabel: string | undefined,
  en: boolean,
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
    default:
      return (routeLabel || "").trim() || routeId || (en ? "Unknown" : "未知");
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
  if (!ms || !Number.isFinite(ms) || ms <= 0) return "–";
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms)} ms`;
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

export function sortClientStats(clients: readonly ClientStatsView[]): ClientStatsView[] {
  return [...clients].sort((a, b) => {
    if (b.total_segments !== a.total_segments) {
      return b.total_segments - a.total_segments;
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
  if (!resp || !Array.isArray(resp.clients) || resp.clients.length === 0 || resp.total_segments <= 0) {
    return {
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
