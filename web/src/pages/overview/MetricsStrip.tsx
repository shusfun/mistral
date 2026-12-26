import { MetricGrid } from "@shared/design-system";
import { formatCount, formatDuration } from "@shared/design-system/format";
import type { LiveSnapshot, StatsResponse } from "../../types";
import { StatusText } from "../../ui/status-text";
import {
  computeTodayCumulativeStats,
  computeTranslationHitRate,
  computeWindowSuccessRate,
  formatLocalHHmm,
  formatRatioOrNoData,
  isSuccessRateLow,
} from "./metrics-model";

export function MetricsStrip({
  live,
  todayStats,
  uiLang,
}: {
  live: LiveSnapshot | null;
  todayStats: StatsResponse | null;
  uiLang: "zh-CN" | "en";
}) {
  const en = uiLang === "en";
  const today = computeTodayCumulativeStats(todayStats);
  const w1h = live?.window_1h;
  const sinceStart = live?.since_start;
  const w1m = live?.window_1m;

  const successRate = computeWindowSuccessRate(w1h);
  const successRateLow = isSuccessRateLow(w1h);
  const successRateText = formatRatioOrNoData(successRate, uiLang);

  const todayRateText = formatRatioOrNoData(today.successRate, uiLang);
  const successSub = todayStats
    ? en
      ? `Today ${todayRateText} · ${formatCount(today.failures, uiLang)} failed`
      : `今日累计 ${todayRateText} · 失败 ${formatCount(today.failures, uiLang)}`
    : en
      ? "Today cumulative: no data"
      : "今日累计：暂无";

  const hitRate = computeTranslationHitRate(sinceStart);
  const hitRateText = formatRatioOrNoData(hitRate, uiLang);
  const startHHmm = formatLocalHHmm(sinceStart?.started_at);
  const hitLabel = startHHmm
    ? en
      ? `Cache hits · since ${startHHmm}`
      : `缓存命中 · 自 ${startHHmm} 启动`
    : en
      ? "Cache hits"
      : "缓存命中";
  const hitSub =
    sinceStart && sinceStart.segments > 0
      ? en
        ? `${formatCount(sinceStart.cache_hits, uiLang)} / ${formatCount(sinceStart.segments, uiLang)} segments`
        : `${formatCount(sinceStart.cache_hits, uiLang)} / ${formatCount(sinceStart.segments, uiLang)} 段`
      : en
        ? "No segments since start"
        : "启动以来暂无翻译段";

  const latencyMs = w1m && typeof w1m.p50_ms === "number" && w1m.p50_ms > 0 ? w1m.p50_ms : null;

  const items = [
    {
      label: en ? "Translated today" : "今日翻译",
      value:
        today.segments !== null
          ? en
            ? `${formatCount(today.segments, uiLang)} seg`
            : `${formatCount(today.segments, uiLang)} 段`
          : en
            ? "No data"
            : "暂无",
      sub:
        today.requests !== null
          ? en
            ? `${formatCount(today.requests, uiLang)} requests today`
            : `今日 ${formatCount(today.requests, uiLang)} 次请求`
          : en
            ? "Waiting for today stats"
            : "暂无今日请求记录",
    },
    {
      label: en ? "Success rate · last hour" : "成功率 · 近 1 小时",
      value: successRateLow ? (
        <span class="ov-metric-attention">
          <StatusText state="attention" dot={false} label={successRateText} lang={uiLang} />
        </span>
      ) : (
        successRateText
      ),
      sub: successSub,
    },
    {
      label: hitLabel,
      value: hitRateText,
      sub: hitSub,
    },
    {
      label: en ? "Typical latency" : "一般耗时",
      value: latencyMs !== null ? formatDuration(latencyMs, uiLang) : en ? "No data" : "暂无",
      sub: en
        ? "Last minute · half of requests finish within this"
        : "近 1 分钟 · 一半请求在此之内",
    },
  ];

  return (
    <div class="ov-metrics">
      <MetricGrid items={items} />
    </div>
  );
}
