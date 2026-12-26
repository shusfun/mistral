// 缓存页顶部 3 个指标卡：占用、已缓存、命中 · 自启动（B4 口径）。
import { formatCount, formatRelativeTitle } from "@shared/design-system/format";
import { StatusText } from "../../ui/status-text";
import {
  formatCacheBytes,
  formatHitCardValue,
  formatUsagePercentLabel,
  usageMeterStyle,
  type CacheHitSummary,
} from "./model";

const NEAR_FULL = 0.85;

export function CacheMetrics({
  loading,
  usedBytes,
  budgetBytes,
  totalEntries,
  rowCount,
  hitSummary,
  en,
  lang,
}: {
  loading: boolean;
  usedBytes: number;
  budgetBytes: number;
  totalEntries: number;
  rowCount: number;
  hitSummary: CacheHitSummary;
  en: boolean;
  lang: string;
}) {
  if (loading) {
    return (
      <div class="ch-metrics" aria-busy="true" aria-label={en ? "Loading cache metrics" : "正在加载缓存指标"}>
        {[0, 1, 2].map((i) => (
          <div key={i} class="ch-metric-card">
            <div class="ui-skeleton-bar" style={{ width: "84px", height: "12px" }} />
            <div class="ui-skeleton-bar" style={{ width: "140px", height: "24px" }} />
            <div class="ui-skeleton-bar" style={{ width: "100%", height: "6px" }} />
          </div>
        ))}
      </div>
    );
  }

  const ratio = budgetBytes > 0 ? usedBytes / budgetBytes : 0;
  const usagePctLabel = formatUsagePercentLabel(usedBytes, budgetBytes, lang);
  const meterStyle = usageMeterStyle(usedBytes, budgetBytes);
  const hitCard = formatHitCardValue(hitSummary, lang);
  const hitTitle = hitSummary.startedAt ? formatRelativeTitle(hitSummary.startedAt, lang) : undefined;

  return (
    <div class="ch-metrics">
      <div class="ch-metric-card">
        <div class="ch-metric-head">
          <span class="ch-metric-label">{en ? "Usage" : "占用"}</span>
          {budgetBytes > 0 && ratio >= NEAR_FULL ? (
            <StatusText
              state="attention"
              label={en ? "Nearly full" : "空间偏紧"}
              title={
                en
                  ? "Least recently used entries are evicted first"
                  : "快满了：最久没用到的译文会先被淘汰"
              }
              lang={lang}
            />
          ) : usedBytes === 0 ? (
            <StatusText state="off" label={en ? "Empty" : "空"} lang={lang} />
          ) : (
            <StatusText state="ok" label={en ? "Plenty of room" : "空间充足"} lang={lang} />
          )}
        </div>
        <div class="ch-metric-value">
          <span>{formatCacheBytes(usedBytes, lang)}</span>
          <small>
            {en
              ? `/ limit ${formatCacheBytes(budgetBytes, lang)}`
              : `/ 上限 ${formatCacheBytes(budgetBytes, lang)}`}
          </small>
        </div>
        <div
          class="ui-meter"
          data-tone={budgetBytes > 0 && ratio >= NEAR_FULL ? "warn" : "ok"}
          role="meter"
          aria-label={en ? "Cache usage" : "缓存占用"}
          aria-valuemin={0}
          aria-valuemax={budgetBytes}
          aria-valuenow={usedBytes}
        >
          <span class="ui-meter-fill" style={meterStyle} />
        </div>
        <div class="ch-metric-sub">
          <span>{usagePctLabel}</span>
          {budgetBytes > 0 && ratio >= NEAR_FULL ? (
            <span>{en ? "Oldest evicted first" : "先淘汰最久未用"}</span>
          ) : null}
        </div>
      </div>

      <div class="ch-metric-card">
        <div class="ch-metric-head">
          <span class="ch-metric-label">{en ? "Cached" : "已缓存"}</span>
        </div>
        <div class="ch-metric-value">
          <span>
            {formatCount(totalEntries, lang)} {en ? "segs" : "段"}
          </span>
        </div>
        <div class="ch-metric-sub">
          <span>
            {rowCount > 0
              ? en
                ? `${formatCount(rowCount, lang)} channel · model group(s)`
                : `分布于 ${formatCount(rowCount, lang)} 组渠道 · 模型`
              : en
                ? "No cached segments"
                : "暂无缓存段落"}
          </span>
        </div>
      </div>

      <div class="ch-metric-card" title={hitTitle}>
        <div class="ch-metric-head">
          <span class="ch-metric-label">{hitCard.label}</span>
        </div>
        <div class="ch-metric-value">
          <span>{hitCard.value}</span>
        </div>
        <div class="ch-metric-sub">
          <span>{hitCard.subtitle}</span>
        </div>
      </div>
    </div>
  );
}
