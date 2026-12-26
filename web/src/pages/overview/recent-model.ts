// 最近活动纯逻辑：来源列去重（避免「缓存 · 缓存」）、最近单渠道耗时提取、错误术语统一。
import { resolveError } from "@shared/design-system/errors";
import { LOCAL_ROUTE_ID, type ChannelView } from "../../llm-types";
import { formatSourceKindLabel } from "../../overview-view";
import type { LiveRecentSegment } from "../../types";

export interface RecentSourceDisplay {
  label: string;
  model?: string;
  title?: string;
  tone: "cloud" | "local" | "cache" | "muted";
}

/** 将相对时间参考时刻钳到不早于记录时间，避免页面保活或时钟微偏显示「N 分钟后」。 */
export function clampRelativeNow(
  now: number,
  ts: string | number | Date | null | undefined,
): number {
  const safeNow = Number.isFinite(now) ? now : Date.now();
  if (ts === null || ts === undefined || ts === "") return safeNow;
  const tsMs = ts instanceof Date ? ts.getTime() : typeof ts === "number" ? ts : Date.parse(ts);
  if (!Number.isFinite(tsMs)) return safeNow;
  return Math.max(safeNow, tsMs);
}

export function formatRecentSource(
  seg: Pick<LiveRecentSegment, "source_kind" | "route_id" | "model">,
  channels: readonly Pick<ChannelView, "id" | "label">[],
  en: boolean,
): RecentSourceDisplay {
  const kind = (seg.source_kind || "").trim();
  if (kind === "cache" || kind === "cache_fallback" || kind === "cache-fallback" || seg.route_id === "cache") {
    return { label: en ? "Cache" : "缓存", tone: "cache" };
  }
  if (kind === "cache-template") {
    return { label: en ? "Cache (template)" : "缓存（模板）", tone: "cache" };
  }
  if (kind === "revision" || kind === "manual" || kind === "human" || seg.route_id === "revision") {
    return { label: en ? "Edited" : "人工修订", tone: "muted" };
  }
  if (kind === "term" || seg.route_id === "term") {
    return { label: en ? "Kept original" : "保留原文", tone: "muted" };
  }
  if (kind === "verbatim" || seg.route_id === "verbatim") {
    return { label: en ? "Code" : "代码块", tone: "muted" };
  }

  let channelLabel = "";
  let title: string | undefined;
  if (seg.route_id === LOCAL_ROUTE_ID) {
    channelLabel = en ? "Local model" : "本地模型";
  } else if (seg.route_id) {
    const matched = channels.find((c) => c.id === seg.route_id);
    if (matched?.label?.trim()) {
      channelLabel = matched.label.trim();
    } else {
      channelLabel = en ? "Deleted channel" : "已删除的渠道";
      title = seg.route_id;
    }
  }
  const srcFallback = formatSourceKindLabel(kind, en);
  return {
    label: channelLabel || srcFallback.label,
    model: seg.model ? seg.model.trim() || undefined : undefined,
    title,
    tone: seg.route_id === LOCAL_ROUTE_ID || kind === "local" ? "local" : srcFallback.tone,
  };
}

/** 将最近活动错误解析为用户文案，并将总览语境中的「路由」统一为「渠道」。 */
export function formatRecentError(err: unknown, uiLang: "zh-CN" | "en"): string {
  const msg = resolveError(err, uiLang).message;
  if (uiLang === "en") {
    return msg.replace(/\broute\b/gi, (m) => (m[0] === "R" ? "Channel" : "channel"));
  }
  return msg.replace(/路由/g, "渠道");
}

/** 从最近活动列表中提取每个路由最近一次有效耗时（ms）。 */
export function buildLatestRouteLatencyMap(
  recentSegments: readonly LiveRecentSegment[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const seg of recentSegments) {
    if (!seg.route_id || map.has(seg.route_id)) continue;
    if (typeof seg.duration_ms === "number" && Number.isFinite(seg.duration_ms) && seg.duration_ms > 0) {
      map.set(seg.route_id, seg.duration_ms);
    }
  }
  return map;
}
