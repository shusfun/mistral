// 缓存页纯函数与口径模型（B4：页面级命中率只取 LiveSnapshot.since_start）。
import { normalizeUiLang } from "@shared/design-system/errors";
import {
  formatAbsolute,
  formatBytes,
  formatCount,
  formatPercent,
  formatRelative,
} from "@shared/design-system/format";
import type { LiveSnapshot } from "../../types";

export const CACHE_METER_MIN_WIDTH_PX = 2;

export interface CacheHitSummary {
  ratio: number | null;
  hits: number;
  segments: number;
  startedAt: string | null;
}

/**
 * 契约 B 命中率口径：仅取 `live.since_start.cache_hits / live.since_start.segments`。
 * 分母为 0 或缺少实时快照时返回 `ratio: null`（界面显示「暂无」，不显示 0%）。
 */
export function cacheHitSummary(live?: LiveSnapshot | null): CacheHitSummary {
  const since = live?.since_start;
  if (!since) {
    return { ratio: null, hits: 0, segments: 0, startedAt: null };
  }
  const segments = typeof since.segments === "number" && Number.isFinite(since.segments) && since.segments > 0
    ? since.segments
    : 0;
  const hits = typeof since.cache_hits === "number" && Number.isFinite(since.cache_hits) && since.cache_hits > 0
    ? since.cache_hits
    : 0;
  const startedAt = typeof since.started_at === "string" && since.started_at.trim()
    ? since.started_at.trim()
    : null;
  if (segments <= 0) {
    return { ratio: null, hits, segments: 0, startedAt };
  }
  return { ratio: hits / segments, hits, segments, startedAt };
}

/** 格式化字节数并裁掉末尾多余 `.0` / `.00`（如 `512.00 MiB` → `512 MiB`）。 */
export function formatCacheBytes(bytes: number | null | undefined, lang?: string | null): string {
  const raw = formatBytes(bytes, lang);
  return raw.replace(/(\.\d*?[1-9])0+(?=\s|$)|\.0+(?=\s|$)/, "$1");
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 提取 ISO 时间在本地时区的 `HH:MM`，无效时返回 null。 */
export function formatStartClock(iso: string | null | undefined): string | null {
  if (typeof iso !== "string") return null;
  const trimmed = iso.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** 占用百分比文案：非零且 <0.1% 显示「不到 0.1%」，复用 formatPercent 的极小阈值逻辑。 */
export function formatUsagePercentLabel(
  used: number,
  budget: number,
  lang?: string | null,
): string {
  const en = normalizeUiLang(lang) === "en";
  if (!Number.isFinite(budget) || budget <= 0) {
    return en ? "No limit" : "无上限";
  }
  if (!Number.isFinite(used) || used <= 0) {
    return "0%";
  }
  const ratio = Math.min(1, used / budget);
  const formatted = formatPercent(ratio, lang);
  if (formatted === "<0.1%") {
    return en ? "less than 0.1%" : "不到 0.1%";
  }
  return formatted;
}

/** 占用进度条样式：非零占比至少保留 2px 可见宽度。 */
export function usageMeterStyle(used: number, budget: number): { width: string; minWidth?: string } {
  if (!Number.isFinite(budget) || budget <= 0 || !Number.isFinite(used) || used <= 0) {
    return { width: "0%" };
  }
  const ratio = Math.min(1, Math.max(0, used / budget));
  return {
    width: `${(ratio * 100).toFixed(2)}%`,
    minWidth: `${CACHE_METER_MIN_WIDTH_PX}px`,
  };
}

/** 构造与顶卡一致的「命中 · 自 HH:MM 启动」标签。 */
export function formatHitCardLabel(
  startedAt: string | null | undefined,
  lang?: string | null,
): string {
  const en = normalizeUiLang(lang) === "en";
  const clock = formatStartClock(startedAt);
  if (clock) {
    return en ? `Hits · since ${clock}` : `命中 · 自 ${clock} 启动`;
  }
  return en ? "Hits · since start" : "命中 · 自启动";
}

/** 构造「命中 · 自 HH:MM 启动」指标卡文案。 */
export function formatHitCardValue(
  summary: CacheHitSummary,
  lang?: string | null,
): { label: string; value: string; subtitle: string } {
  const en = normalizeUiLang(lang) === "en";
  const label = formatHitCardLabel(summary.startedAt, lang);

  if (summary.ratio === null) {
    return {
      label,
      value: en ? "N/A" : "暂无",
      subtitle: en ? "No translations since start" : "自启动以来暂无翻译请求",
    };
  }

  return {
    label,
    value: formatPercent(summary.ratio, lang, { digits: 0 }),
    subtitle: en
      ? `${formatCount(summary.hits, lang)} / ${formatCount(summary.segments, lang)} segs`
      : `${formatCount(summary.hits, lang)} / ${formatCount(summary.segments, lang)} 段`,
  };
}

/** 表格行「存储查询命中」展示文案与悬停说明（不用于页面级命中率）。 */
export function formatScopeLookupText(
  hits: number,
  misses: number,
  lang?: string | null,
): { ratio: number | null; lookups: number; text: string; detail: string; title: string } {
  const en = normalizeUiLang(lang) === "en";
  const safeHits = Number.isFinite(hits) && hits > 0 ? hits : 0;
  const safeMisses = Number.isFinite(misses) && misses > 0 ? misses : 0;
  const lookups = safeHits + safeMisses;

  if (lookups <= 0) {
    return {
      ratio: null,
      lookups: 0,
      text: en ? "No lookups" : "暂无查询",
      detail: en ? "No lookups" : "暂无查询",
      title: en ? "By store lookup: no lookups yet" : "按存储查询计：暂无查询",
    };
  }

  const ratio = safeHits / lookups;
  const pct = formatPercent(ratio, lang);
  const hText = formatCount(safeHits, lang);
  const lText = formatCount(lookups, lang);

  return {
    ratio,
    lookups,
    text: en ? `${hText} / ${lText} lookups · ${pct}` : `${hText} / ${lText} 次 · ${pct}`,
    detail: `${hText} / ${lText} · ${pct}`,
    title: en
      ? `By store lookup: ${hText} hits / ${lText} lookups`
      : `按存储查询计：命中 ${hText} / 查询 ${lText}`,
  };
}

/** 「清空全部缓存」确认文案（同时供 DangerConfirm 属性与单元测试校验）。 */
export function buildClearAllConfirmCopy(
  entries: number,
  usedBytes: number,
  lang?: string | null,
  startedAt?: string | null,
): { title: string; confirmLabel: string; count: number; footprint: string; message: string } {
  const en = normalizeUiLang(lang) === "en";
  const safeEntries = Number.isFinite(entries) && entries > 0 ? entries : 0;
  const countText = formatCount(safeEntries, lang);
  const footprint = formatCacheBytes(usedBytes, lang);
  const hitLabel = formatHitCardLabel(startedAt, lang);
  return {
    title: en ? "Clear all cache" : "清空全部缓存",
    confirmLabel: en ? "Clear all" : "清空全部",
    count: safeEntries,
    footprint,
    message: en
      ? `This will delete ${countText} segments (${footprint}). It cannot be undone. Dictionaries and manual revisions are kept; per-channel store lookup stats reset to zero ("${hitLabel}" is unaffected).`
      : `将删除 ${countText} 段（${footprint}），不可恢复。词库与人工修订保留；各渠道的存储查询命中统计归零（「${hitLabel}」不受影响）。`,
  };
}

/** 单行清空确认的 target 文案：含渠道 · 模型与段数。 */
export function buildClearRowTarget(
  routeName: string,
  model: string | undefined,
  modelLabel: string,
  entries: number,
  lang?: string | null,
): string {
  const en = normalizeUiLang(lang) === "en";
  const what = model ? `${routeName} · ${modelLabel}` : routeName;
  const countText = formatCount(Number.isFinite(entries) && entries > 0 ? entries : 0, lang);
  return en ? `${what} (${countText} segments)` : `${what}（${countText} 段）`;
}

/** 缓存详情「最近写入」格式化：无值或非法时间戳统一显示「—」，有效值附绝对时间 title。 */
export function formatCacheLastWritten(
  iso: string | null | undefined,
  lang?: string | null,
  now?: number,
): { text: string; title?: string; missing: boolean } {
  const trimmed = (iso || "").trim();
  if (!trimmed) {
    return { text: "—", missing: true };
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    return { text: "—", missing: true };
  }
  return {
    text: formatRelative(trimmed, lang, now),
    title: formatAbsolute(trimmed, lang, { withZone: true }),
    missing: false,
  };
}
