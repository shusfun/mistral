// 概览页纯逻辑：模式判定、异常路由置前露出、冷却检测、指标格式化与「最近活动」折叠持久化。
// 零 DOM / Preact 运行时依赖，供单测直接覆盖。
import type { RouteHealth } from "./llm-types";
import type { LiveRecentSegment, PrimaryRoute, RouteId } from "./types";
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
export function formatRemainingCountdown(untilIso: string | undefined, now: number): string {
  const ts = parseFutureMs(untilIso, now);
  if (ts === null) return "";
  const left = Math.max(0, Math.ceil((ts - now) / 1000));
  if (left >= 60) return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  return `${left}s`;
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

/** 同段合并在飞计数文案。 */
export function formatMergedInflightText(count: number | undefined, en: boolean): string {
  const n = typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return en ? `Merged ${n}` : `同段合并 ${n}`;
}

/** 并发降档倒计时文案。 */
export function formatThrottleText(untilIso: string | undefined, now: number, en: boolean): string {
  const cd = formatRemainingCountdown(untilIso, now);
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
      return { label: en ? "Cache" : "缓存", tone: "cache" };
    case "cache-template":
      return { label: en ? "Cache (template)" : "缓存（模板）", tone: "cache" };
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
  if (!tsIso) return "–";
  const ts = Date.parse(tsIso);
  if (!Number.isFinite(ts)) return "–";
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
      return en ? "Workbench" : "翻译工作台";
    case "api":
      return "API";
    case "curate":
    case "glossary_curate":
      return en ? "Glossary curation" : "术语整理";
    default:
      return en ? "Unknown" : "未知";
  }
}

/** 异常路由行「修复」按钮跳转目标。 */
export function formatRouteRepairTarget(
  routeId: string,
  localReady: boolean,
): { route: RouteId; subPath?: string } {
  if (routeId === "local") {
    return { route: localReady ? "instances" : "models" };
  }
  return { route: "channels", subPath: `edit:${routeId}` };
}
