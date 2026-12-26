// 总览页 4 项核心指标口径与边界计算（纯逻辑，无 DOM / Preact 依赖）。
import { formatPercent } from "@shared/design-system/format";
import { normalizeUiLang } from "@shared/design-system/errors";
import type { LiveSinceStart, LiveTranslationWindow, StatsResponse } from "../../types";

/** 近 1 小时成功率低于 95% 且样本量 >= 20 段时才视为偏低并着色。 */
export const SUCCESS_RATE_LOW_THRESHOLD = 0.95;
export const SUCCESS_RATE_MIN_SEGMENTS = 20;

export function computeTranslationHitRate(sinceStart?: LiveSinceStart | null): number | null {
  if (!sinceStart || typeof sinceStart.segments !== "number" || !Number.isFinite(sinceStart.segments) || sinceStart.segments <= 0) {
    return null;
  }
  const hits = typeof sinceStart.cache_hits === "number" && Number.isFinite(sinceStart.cache_hits) && sinceStart.cache_hits > 0
    ? sinceStart.cache_hits
    : 0;
  return Math.max(0, Math.min(1, hits / sinceStart.segments));
}

export function computeWindowSuccessRate(window1h?: LiveTranslationWindow | null): number | null {
  if (!window1h || typeof window1h.segments !== "number" || !Number.isFinite(window1h.segments) || window1h.segments <= 0) {
    return null;
  }
  const failures = typeof window1h.failures === "number" && Number.isFinite(window1h.failures) && window1h.failures > 0
    ? window1h.failures
    : 0;
  return Math.max(0, Math.min(1, (window1h.segments - failures) / window1h.segments));
}

export function isSuccessRateLow(window1h?: LiveTranslationWindow | null): boolean {
  if (!window1h || typeof window1h.segments !== "number" || !Number.isFinite(window1h.segments)) {
    return false;
  }
  if (window1h.segments < SUCCESS_RATE_MIN_SEGMENTS) {
    return false;
  }
  const rate = computeWindowSuccessRate(window1h);
  return rate !== null && rate < SUCCESS_RATE_LOW_THRESHOLD;
}

export function formatRatioOrNoData(ratio: number | null | undefined, lang?: string | null): string {
  const isEn = normalizeUiLang(lang) === "en";
  if (ratio === null || ratio === undefined || typeof ratio !== "number" || !Number.isFinite(ratio)) {
    return isEn ? "No data" : "暂无";
  }
  return formatPercent(ratio, lang);
}

export function formatLocalHHmm(iso?: string | null): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function computeTodayCumulativeStats(todayStats?: StatsResponse | null): {
  segments: number | null;
  requests: number | null;
  successRate: number | null;
  failures: number;
} {
  if (!todayStats) {
    return { segments: null, requests: null, successRate: null, failures: 0 };
  }
  const segments = typeof todayStats.total_segments === "number" && Number.isFinite(todayStats.total_segments)
    ? todayStats.total_segments
    : null;
  const requests = typeof todayStats.total_requests === "number" && Number.isFinite(todayStats.total_requests)
    ? todayStats.total_requests
    : null;
  let successes = 0;
  let failures = 0;
  if (Array.isArray(todayStats.clients)) {
    for (const c of todayStats.clients) {
      successes += typeof c.success_count === "number" && Number.isFinite(c.success_count) ? Math.max(0, c.success_count) : 0;
      failures += typeof c.failure_count === "number" && Number.isFinite(c.failure_count) ? Math.max(0, c.failure_count) : 0;
    }
  }
  const total = successes + failures;
  return {
    segments,
    requests,
    successRate: total > 0 ? Math.max(0, Math.min(1, successes / total)) : null,
    failures,
  };
}
