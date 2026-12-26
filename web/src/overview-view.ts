// 概览页纯逻辑：模式判定、异常路由置前露出、冷却检测、指标格式化与「最近活动」折叠持久化。
// 零 DOM / Preact 运行时依赖，供单测直接覆盖。
import { LOCAL_ROUTE_ID, type ChannelView, type RouteHealth } from "./llm-types";
import type { LiveRecentSegment, PrimaryRoute, RouteId, StatsResponse } from "./types";
import type { Tone } from "./ui/primitives";

export const RECENT_COLLAPSED_STORAGE_KEY = "mistral:overview:recent-collapsed";

export type OverviewMode = "cloud" | "local" | "none";
export type RouteIssueLevel = "error" | "warn" | "none";

/** 概览重心判定：严格只看后端 `primary_route.kind`。 */
export function resolveOverviewMode(primaryRoute?: PrimaryRoute | null): OverviewMode {
  if (primaryRoute?.kind === "cloud") return "cloud";
  if (primaryRoute?.kind === "local") return "local";
  return "none";
}

function findConfiguredFirstCloud(
  routeOrder: readonly string[],
  channels: readonly ChannelView[],
): ChannelView | null {
  const byId = new Map(channels.map((c) => [c.id, c]));
  for (const id of routeOrder) {
    if (id === LOCAL_ROUTE_ID) break;
    const ch = byId.get(id);
    if (ch && ch.enabled) return ch;
  }
  return null;
}

function formatCloudUnavailableReason(state: RouteHealth["state"] | undefined, en: boolean): string {
  if (state === "cooldown") return en ? "cooling down" : "冷却中";
  if (state === "half_open") return en ? "recovering" : "探测恢复中";
  return en ? "unavailable" : "不可用";
}

/**
 * 概览页头状态与说明：
 * 若用户配置的第一顺位是已启用的云端渠道，但该渠道当前在冷却/半开/失败导致 `primary_route`
 * 临时切到了本地模型或无可用路由（冷却/探测恢复中且无本地模型），明确提示云端优先与当前恢复状态。
 */
export function resolveOverviewHeaderState(input: {
  routeOrder: readonly string[];
  channels: readonly ChannelView[];
  health: Record<string, RouteHealth>;
  primaryRoute?: PrimaryRoute | null;
  primaryRowText?: string;
  primaryRowTone?: Tone;
  stateText: string;
  stateTone: Tone;
  en: boolean;
}): { tone: Tone; statusText: string; description: string } {
  const {
    routeOrder,
    channels,
    health,
    primaryRoute,
    primaryRowText,
    primaryRowTone,
    stateText,
    stateTone,
    en,
  } = input;
  const mode = resolveOverviewMode(primaryRoute);
  const primaryLabel =
    primaryRoute?.label ||
    (mode === "local" ? (en ? "Local model" : "本地模型") : "");
  const primaryModel = primaryRoute?.model || "";

  if (mode === "none") {
    const configuredFirstCloud = findConfiguredFirstCloud(routeOrder, channels);
    if (configuredFirstCloud) {
      const st = health[configuredFirstCloud.id]?.state;
      if (st === "cooldown" || st === "half_open") {
        const reason = formatCloudUnavailableReason(st, en);
        return {
          tone: "warn",
          statusText: en
            ? `Cloud first · ${configuredFirstCloud.label} ${reason} (auto-recovering)`
            : `云端优先 · ${configuredFirstCloud.label} ${reason}（等待自动恢复）`,
          description: en
            ? `${configuredFirstCloud.label} is currently ${reason} and will resume automatically; no local standby model is installed.`
            : `${configuredFirstCloud.label} 当前${reason}，恢复后自动恢复翻译；目前无备用本地模型可接管。`,
        };
      }
    }
    return {
      tone: "error",
      statusText: en ? "No active route" : "没有可用路由",
      description: en
        ? "No enabled route is available. Add and enable a cloud channel, or install the local model."
        : "当前没有可用的已启用路由。请添加并启用云端渠道，或安装并启用本地模型。",
    };
  }

  if (mode === "local") {
    const configuredFirstCloud = findConfiguredFirstCloud(routeOrder, channels);
    if (configuredFirstCloud) {
      const st = health[configuredFirstCloud.id]?.state;
      const reason = formatCloudUnavailableReason(st, en);
      const tone: Tone = st === "cooldown" || st === "half_open" ? "warn" : "error";
      return {
        tone,
        statusText: en
          ? `Cloud first · ${configuredFirstCloud.label} ${reason} (local active temporarily)`
          : `云端优先 · ${configuredFirstCloud.label} ${reason}（暂由本地接管）`,
        description: en
          ? `${configuredFirstCloud.label} is currently ${reason}; local model (${primaryModel || "local model"}) is handling translations until it recovers.`
          : `${configuredFirstCloud.label} 当前${reason}，暂由本地模型（${primaryModel || "本地模型"}）接管翻译；恢复后自动切回云端。`,
      };
    }
    return {
      tone: primaryRowTone ?? stateTone,
      statusText: en
        ? `Local first · Local model ${stateText}`
        : `本地优先 · 本地模型 ${stateText}`,
      description: en
        ? `New translations go to ${primaryModel || "local model"} and reuse local cache. Falls back to cloud if unavailable.`
        : `当前由 ${primaryModel || "本地模型"} 承接新翻译，复用全部本地缓存；不可用时回退云端。`,
    };
  }

  return {
    tone: primaryRowTone ?? "ok",
    statusText: en
      ? `Cloud first · ${primaryLabel} ${primaryRowText || "Ready"}`
      : `云端优先 · ${primaryLabel} ${primaryRowText || "正常"}`,
    description: en
      ? `New translations go to ${primaryLabel}${primaryModel ? ` / ${primaryModel}` : ""}. Local model stays on standby until needed.`
      : `当前由 ${primaryLabel}${primaryModel ? ` / ${primaryModel}` : ""} 承接新翻译；本地模型备用，用到时才启动。`,
  };
}

function parseFutureMs(iso: string | undefined, now: number): number | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts) || ts <= now) return null;
  return ts;
}

/** 判断路由当前是否处于并发降档冷却窗口（limit_cooldown_until 在未来）。 */
export function isRouteLimitThrottled(health: RouteHealth | undefined, now: number): boolean {
  return parseFutureMs(health?.limit_cooldown_until, now) !== null;
}

/** 冷却倒计时（秒或 m:ss），仅在目标时间晚于 now 时返回非空串。 */
export function formatRemainingCountdown(untilIso: string | undefined, now: number, en = false): string {
  const ts = parseFutureMs(untilIso, now);
  if (ts === null) return "";
  const left = Math.max(0, Math.ceil((ts - now) / 1000));
  if (left >= 60) return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  return en ? `${left}s` : `${left} 秒`;
}

/** 是否需要启动 1 秒本地倒计时器（仅存在未过期冷却或并发降档时开启）。 */
export function hasActiveRouteCooldown(input: {
  localState?: string;
  localCooldownUntil?: string;
  health?: Record<string, RouteHealth>;
  now: number;
}): boolean {
  const { localState, localCooldownUntil, health, now } = input;
  if (localState === "cooldown" && parseFutureMs(localCooldownUntil, now) !== null) {
    return true;
  }
  for (const h of Object.values(health || {})) {
    if (h.state === "cooldown" && parseFutureMs(h.until, now) !== null) {
      return true;
    }
    if (isRouteLimitThrottled(h, now)) {
      return true;
    }
  }
  return false;
}

/** 将路由状态归类为：红色需处理（error）、黄色自愈（warn）、正常/停用（none）。 */
export function classifyRouteIssue(
  row: {
    tone: Tone;
    health?: RouteHealth;
    participating: boolean;
  },
  now: number,
): RouteIssueLevel {
  if (!row.participating) return "none";
  if (row.tone === "error") return "error";
  if (row.tone === "warn" || isRouteLimitThrottled(row.health, now)) return "warn";
  return "none";
}

/**
 * 路由表裁剪：默认最多显示前 `limit` 条，但处于红/黄异常的路由无论排第几都必须露出。
 */
export function selectOverviewRouteRows<T extends { id: string; issueLevel: RouteIssueLevel }>(
  rows: readonly T[],
  limit = 5,
): { visible: T[]; hidden: T[]; hiddenCount: number } {
  const safeLimit = Math.max(0, Math.floor(limit));
  const visible: T[] = [];
  const hidden: T[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (i < safeLimit || row.issueLevel === "error" || row.issueLevel === "warn") {
      visible.push(row);
    } else {
      hidden.push(row);
    }
  }
  return { visible, hidden, hiddenCount: hidden.length };
}

/** 读取「最近活动」折叠状态；默认展开（false）。 */
export function readRecentCollapsed(
  storage?: Pick<Storage, "getItem"> | null,
): boolean {
  const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  if (!target) return false;
  try {
    const raw = target.getItem(RECENT_COLLAPSED_STORAGE_KEY);
    return raw === "1" || raw === "true";
  } catch {
    return false;
  }
}

/** 保存「最近活动」折叠状态。 */
export function writeRecentCollapsed(
  collapsed: boolean,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  if (!target) return;
  try {
    target.setItem(RECENT_COLLAPSED_STORAGE_KEY, collapsed ? "1" : "0");
  } catch {
    // 隐私模式或配额受限时不中断交互
  }
}

/** 缓存命中率：未知或分母为 0 时显示「未知」，绝不落 0%。 */
export function formatCacheHitRate(
  cache: { lookups?: number | null; hits?: number | null } | null | undefined,
  en: boolean,
): string {
  if (!cache || typeof cache.lookups !== "number" || !Number.isFinite(cache.lookups) || cache.lookups <= 0) {
    return en ? "Unknown" : "未知";
  }
  const hits = typeof cache.hits === "number" && Number.isFinite(cache.hits) && cache.hits > 0 ? cache.hits : 0;
  const pct = Math.max(0, Math.min(100, (hits / cache.lookups) * 100));
  if (pct === 100 || pct === 0) return `${pct.toFixed(0)}%`;
  return `${pct.toFixed(1)}%`;
}

/** 延迟格式化：未知或 <=0 显示「未知」。 */
export function formatLatencyValue(ms: number | null | undefined, en: boolean): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
    return en ? "Unknown" : "未知";
  }
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms)} ms`;
}

/** SSE 实时指示：不展示任何版本号数字。 */
export function formatLiveSyncLabel(
  sseConnected: boolean,
  en: boolean,
): { tone: "ok" | "off"; text: string } {
  return sseConnected
    ? { tone: "ok", text: en ? "Live" : "实时" }
    : { tone: "off", text: en ? "Disconnected" : "已断开" };
}

/** 同段合并在飞计数文案；仅在真正发生同段合并等待（>0）时返回非空文案。 */
export function formatMergedInflightText(count: number | undefined, en: boolean): string {
  const n = typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  if (n <= 0) return "";
  return en ? `Merged ${n}` : `同段合并 ${n}`;
}

/** 并发降档倒计时文案。 */
export function formatThrottleText(untilIso: string | undefined, now: number, en: boolean): string {
  const cd = formatRemainingCountdown(untilIso, now, en);
  if (!cd) return "";
  return en ? `Throttled ${cd}` : `并发降档 ${cd}`;
}

/** 最近活动来源标签与语气。 */
export function formatSourceKindLabel(
  sourceKind: string | undefined,
  en: boolean,
): { label: string; tone: "cloud" | "local" | "cache" | "muted" } {
  switch ((sourceKind || "").trim()) {
    case "cloud":
      return { label: en ? "Cloud" : "云端", tone: "cloud" };
    case "deepl":
      return { label: "DeepL", tone: "cloud" };
    case "local":
      return { label: en ? "Local" : "本地", tone: "local" };
    case "cache":
    case "cache_fallback":
    case "cache-fallback":
      return { label: en ? "Cache" : "缓存", tone: "cache" };
    case "cache-template":
      return { label: en ? "Cache (template)" : "缓存（模板）", tone: "cache" };
    case "revision":
    case "manual":
    case "human":
      return { label: en ? "Edited" : "人工修订", tone: "muted" };
    case "term":
      return { label: en ? "Kept original" : "保留原文", tone: "muted" };
    case "verbatim":
      return { label: en ? "Code" : "代码块", tone: "muted" };
    default:
      return { label: en ? "Unknown" : "未知", tone: "muted" };
  }
}

/** 最近活动时间列（HH:MM:SS）。 */
export function formatLiveActivityTime(tsIso: string | undefined): string {
  if (!tsIso) return "—";
  const ts = Date.parse(tsIso);
  if (!Number.isFinite(ts)) return "—";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

/** 最近活动客户端名格式化。 */
export function formatRecentClientLabel(
  seg: Pick<LiveRecentSegment, "client_type" | "client_label">,
  en: boolean,
): string {
  const custom = (seg.client_label || "").trim();
  const rawType = (seg.client_type || "").trim();
  const isGeneric =
    !custom ||
    custom === rawType ||
    custom === "unknown" ||
    custom === "t3_powertools" ||
    custom === "browser_extension" ||
    custom === "glossary_curate";
  if (!isGeneric) return custom;
  switch (rawType) {
    case "t3pt":
    case "t3_powertools":
      return "T3 PowerTools";
    case "extension":
    case "browser_extension":
      return en ? "Extension" : "轻译扩展";
    case "manager":
      return en ? "Manager" : "管理台";
    case "api":
      return "API";
    case "curate":
    case "glossary_curate":
      return en ? "Glossary curation" : "术语整理";
    default:
      return en ? "Unknown" : "未知";
  }
}

/** 今日翻译/请求指标卡文案：仅有术语整理等非翻译段落请求时，不误导为「0 段」。 */
export function formatTodayStatsMetric(
  todayStats: Pick<StatsResponse, "total_segments" | "total_requests"> | null | undefined,
  opts: {
    en: boolean;
    curateText: string;
    formatNum: (n: number, en: boolean) => string;
    unknownText: string;
  },
): { label: string; value: string; sub: string } {
  const { en, curateText, formatNum, unknownText } = opts;
  if (!todayStats) {
    return {
      label: en ? "Translated today" : "今日翻译",
      value: unknownText,
      sub: en ? "Loading today stats" : "正在读取今日统计",
    };
  }
  const segs = todayStats.total_segments || 0;
  const reqs =
    typeof todayStats.total_requests === "number" && Number.isFinite(todayStats.total_requests)
      ? todayStats.total_requests
      : null;
  if (segs === 0 && reqs !== null && reqs > 0) {
    return {
      label: en ? "Requests today" : "今日请求",
      value: en ? `${formatNum(reqs, en)} req` : `${formatNum(reqs, en)} 次请求`,
      sub: en ? `Non-segment only · ${curateText}` : `仅非翻译段落调用 · ${curateText}`,
    };
  }
  return {
    label: en ? "Translated today" : "今日翻译",
    value: en ? `${formatNum(segs, en)} seg` : `${formatNum(segs, en)} 段`,
    sub: en
      ? `${reqs !== null ? `${formatNum(reqs, en)} req` : "Requests unknown"} · ${curateText}`
      : `${reqs !== null ? `${formatNum(reqs, en)} 次请求` : "请求数未知"} · ${curateText}`,
  };
}

/** 异常路由行「修复」按钮跳转目标。 */
export function formatRouteRepairTarget(
  routeId: string,
  localReady: boolean,
): { route: RouteId; subPath?: string } {
  if (routeId === "local") {
    return { route: "local-models", subPath: localReady ? "instances" : "models" };
  }
  return { route: "channels", subPath: `edit:${routeId}` };
}

/** 运行时故障横幅原因：优先使用服务端人话摘要 `last_failure.summary`，否则回退到错误码映射文案。 */
export function resolveRuntimeFaultReason(
  status: { error?: string; last_failure?: { summary?: string } | null },
  resolveErrorMessage: (code: string) => string,
): string {
  const summary = status.last_failure?.summary?.trim();
  if (summary) return summary;
  return status.error ? resolveErrorMessage(status.error) : "";
}

/** 后端自动选择理由次要说明：仅在 reason 有值时返回；服务端只给中文，英文界面亦原样保留 reason。 */
export function formatBackendDecisionNote(
  decision: { reason?: string } | null | undefined,
  en: boolean,
): string | null {
  const reason = decision?.reason?.trim();
  if (!reason) return null;
  return en ? `Backend: ${reason}` : `后端选择：${reason}`;
}
