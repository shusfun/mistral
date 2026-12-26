// 渠道路由纯逻辑：状态推导、并发文案、路由指标、推送签名与冷启动阻塞原因。
import { resolveError } from "@shared/design-system/errors";
import "../../manager-errors";
import {
  LOCAL_ROUTE_ID,
  type ChannelKind,
  type ChannelView,
  type RouteHealth,
} from "../../llm-types";
import type { PrimaryRoute } from "../../types";
import {
  classifyChannelErrorTone,
  normalizeErrorDetail,
  type SessionTestOutcome,
} from "./channel-errors";

export type ChannelTone = "ok" | "warn" | "error" | "off" | "info" | "busy";

export interface LastTestSummary {
  ok: boolean;
  /** 毫秒时间戳；后端没记测试时间时为 NaN。 */
  at: number;
  latency?: number;
  error?: string;
  detail?: string;
  model?: string;
}

export interface RouteRowLike {
  id: string;
  inRoute: boolean;
  channel?: ChannelView;
}

/** 冷却倒计时（纯函数，避免引入 api/design-system 运行时）。 */
function formatCountdown(untilIso: string | undefined, now: number, en = false): string {
  if (!untilIso) return "";
  const ts = Date.parse(untilIso);
  if (!Number.isFinite(ts)) return "";
  const left = Math.max(0, Math.ceil((ts - now) / 1000));
  if (left >= 60) return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  // 与总览、故障条一致：中文写「N 秒」，不混英文单位。
  return en ? `${left}s` : `${left} 秒`;
}

/** 冷启动快通道禁用时的直接阻塞原因（供设置页复用）。 */
export function coldStartBlockReason(input: {
  localDeployed: boolean;
  localFirst: boolean;
  hasAvailableCloud: boolean;
  en: boolean;
}): string {
  const { localDeployed, localFirst, hasAvailableCloud, en } = input;
  if (!localDeployed) {
    return en ? "Download and enable the local model first" : "先下载并启用本地模型";
  }
  if (!localFirst) {
    return en ? "Move the local model to the top of the enabled channels" : "先在渠道页把本地模型排到启用渠道的第一位";
  }
  if (!hasAvailableCloud) {
    return en ? "Add and enable a cloud channel with an API key" : "先添加并启用一个已填 Key 的云端渠道";
  }
  return "";
}

/** 从渠道模型列表与当前会话测试结果中选出当前模型最新的一次测试。 */
export function pickLastTest(ch: ChannelView, session?: SessionTestOutcome): LastTestSummary | null {
  const item = ch.model ? ch.models?.items.find((m) => m.id === ch.model) : undefined;
  const fromItem: LastTestSummary | null =
    item && item.status !== "untested"
      ? {
          ok: item.status === "ok",
          at: item.tested_at ? Date.parse(item.tested_at) : NaN,
          latency: item.latency_ms,
          error: item.error,
          model: item.id,
        }
      : null;
  const fromSession: LastTestSummary | null =
    session && (session.model ?? "") === (ch.model ?? "")
      ? {
          ok: session.ok,
          at: session.at,
          latency: session.latency_ms,
          error: session.error,
          detail: session.detail,
          model: session.model,
        }
      : null;
  if (!fromItem) return fromSession;
  if (!fromSession) return fromItem;
  return !(fromItem.at > fromSession.at) ? fromSession : fromItem;
}

/** 格式化渠道的只读并发状态灰字：带 active 时「在飞 a / 上限 n · 排队 m」，否则「并发 n · 排队 m」。已停用/DeepL 隐藏上限。 */
export function formatConcurrencyLine(
  health?: Pick<RouteHealth, "concurrency_limit" | "waiting" | "active" | "limit_cooldown_until"> | null,
  en = false,
  options?: { enabled?: boolean; kind?: ChannelKind; now?: number },
): string {
  if (options?.enabled === false || options?.kind === "deepl") {
    return "";
  }
  const parts: string[] = [];
  const rawLimit = health?.concurrency_limit;
  if (typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit >= 1) {
    const limit = Math.floor(rawLimit);
    const rawWaiting = health?.waiting;
    const waiting =
      typeof rawWaiting === "number" && Number.isFinite(rawWaiting) && rawWaiting > 0
        ? Math.floor(rawWaiting)
        : 0;
    const rawActive = health?.active;
    if (typeof rawActive === "number" && Number.isFinite(rawActive)) {
      const active = rawActive > 0 ? Math.floor(rawActive) : 0;
      parts.push(
        en
          ? `Active ${active} / ${limit} · Queue ${waiting}`
          : `在飞 ${active} / 上限 ${limit} · 排队 ${waiting}`,
      );
    } else {
      parts.push(en ? `Concurrency ${limit} · Queue ${waiting}` : `并发 ${limit} · 排队 ${waiting}`);
    }
  }
  if (options?.now !== undefined && health?.limit_cooldown_until) {
    const ts = Date.parse(health.limit_cooldown_until);
    if (Number.isFinite(ts) && ts > options.now) {
      const cd = formatCountdown(health.limit_cooldown_until, options.now, en);
      if (cd) {
        parts.push(en ? `Throttled · recovers in ${cd}` : `并发降档 · ${cd} 后恢复`);
      }
    }
  }
  return parts.join(" · ");
}

/** 云端渠道单行主状态推导（唯一主状态）。 */
export function deriveChannelStatus(input: {
  channel: ChannelView;
  inRoute: boolean;
  health?: RouteHealth;
  lastTest?: LastTestSummary | null;
  now: number;
  en: boolean;
}): { tone: ChannelTone; text: string; detail?: string } {
  const { channel, inRoute, health, lastTest, now, en } = input;
  const detail = normalizeErrorDetail(health?.last_error_detail) || undefined;
  if (!channel.enabled || !inRoute) {
    return { tone: "off", text: en ? "Disabled" : "已停用" };
  }
  if (!channel.has_key) {
    return { tone: "error", text: en ? "No key" : "缺少 Key" };
  }
  if (health?.state === "cooldown") {
    const cd = formatCountdown(health.until, now, en);
    return {
      tone: "warn",
      text: cd ? `${en ? "Cooling down" : "冷却中"} ${cd}` : en ? "Cooling down" : "冷却中",
      detail,
    };
  }
  if (health?.state === "half_open") {
    return { tone: "warn", text: en ? "Waiting to retry" : "等待重试", detail };
  }
  if (health?.state === "failed") {
    return { tone: "error", text: en ? "Failed" : "失败", detail };
  }
  if (lastTest && !lastTest.ok) {
    const tone = lastTest.error ? classifyChannelErrorTone(lastTest.error) : "warn";
    return {
      tone,
      text: en ? "Last test failed" : "上次测试未通过",
      detail: normalizeErrorDetail(lastTest.detail) || undefined,
    };
  }
  return { tone: "ok", text: en ? "Ready" : "正常" };
}

/** 判断本地模型是否处于「排在可用云端之后、且当前未在运行」的备用状态。优先使用后端 primary_route。 */
export function isLocalStandby(input: {
  rows: RouteRowLike[];
  health: Record<string, RouteHealth>;
  localDeployed: boolean;
  localState: string;
  primaryRoute?: PrimaryRoute | null;
}): boolean {
  const { rows, health, localDeployed, localState, primaryRoute } = input;
  if (!localDeployed) return false;
  if (localState === "running" || localState === "starting" || localState === "loading") {
    return false;
  }
  if (primaryRoute && typeof primaryRoute.kind === "string") {
    return primaryRoute.kind === "cloud";
  }
  const localIdx = rows.findIndex((r) => r.id === LOCAL_ROUTE_ID && isRouteParticipating(r, localDeployed));
  if (localIdx <= 0) return false;
  for (let i = 0; i < localIdx; i++) {
    const r = rows[i];
    if (r.id === LOCAL_ROUTE_ID || !isRouteParticipating(r, localDeployed)) continue;
    const ch = r.channel;
    if (!ch || !ch.enabled || !ch.has_key) continue;
    const hs = health[r.id]?.state;
    if (hs === "disabled" || hs === "cooldown" || hs === "failed" || (hs as string) === "open") continue;
    return true;
  }
  return false;
}

/** 本地模型行主状态与副行推导。副行不重复模型名，展示加速后端或翻译后的错误。 */
export function deriveLocalStatus(input: {
  hasModel: boolean;
  hasEngine: boolean;
  autoStart: boolean;
  state: string;
  stateLabel: string;
  error?: string;
  health?: RouteHealth;
  backend?: string;
  standby?: boolean;
  now: number;
  en: boolean;
}): { tone: ChannelTone; text: string; sub: string; detail?: string } {
  const { hasModel, hasEngine, autoStart, state, stateLabel, error, health, backend, standby, now, en } = input;
  const lang = en ? "en" : "zh-CN";
  const detail = normalizeErrorDetail(health?.last_error_detail) || undefined;
  const backendText = backend ? backend.toUpperCase() : en ? "Auto backend" : "自动后端";
  const errCode = health?.last_error || error;
  const errText = errCode ? resolveError(errCode, lang).message : "";

  if (!hasModel || !hasEngine) {
    return {
      tone: "off",
      text: en ? "Not deployed" : "未部署",
      sub: en ? "Go to Local Models to deploy" : "去部署实例安装并启用模型",
      detail,
    };
  }
  if (health?.state === "cooldown" || state === "cooldown") {
    const cd = formatCountdown(health?.until, now, en);
    return {
      tone: "warn",
      text: cd ? `${en ? "Cooling down" : "冷却中"} ${cd}` : en ? "Cooling down" : "冷却中",
      sub: errText || backendText,
      detail,
    };
  }
  if (health?.state === "half_open") {
    return {
      tone: "warn",
      text: en ? "Waiting to retry" : "等待重试",
      sub: errText || backendText,
      detail,
    };
  }
  if (health?.state === "failed" || state === "failed") {
    return {
      tone: "error",
      text: state === "failed" ? stateLabel : en ? "Failed" : "失败",
      sub: errText || backendText,
      detail,
    };
  }
  if (state === "running") {
    return { tone: "ok", text: stateLabel, sub: backendText, detail };
  }
  if (state === "starting" || state === "loading") {
    return { tone: "busy", text: stateLabel, sub: backendText, detail };
  }
  if (standby) {
    return {
      tone: "off",
      text: en ? "Standby · starts when needed" : "备用 · 用到时才启动",
      sub: backendText,
      detail,
    };
  }
  return {
    tone: autoStart ? "ok" : "off",
    text: autoStart ? (en ? "Starts on demand" : "按需启动") : stateLabel,
    sub: backendText,
    detail,
  };
}

/** 判断单行是否已启用且实际参与路由。 */
export function isRouteParticipating(row: RouteRowLike, localDeployed = true): boolean {
  if (!row.inRoute) return false;
  if (row.id === LOCAL_ROUTE_ID) return localDeployed;
  return Boolean(row.channel?.enabled);
}

/** 选出当前真正承接请求的路由 ID：按顺序第一个参与路由且状态 tone 为 ok 的行；无则返回 null。 */
export function servingRouteId(
  rows: RouteRowLike[],
  statusById: Record<string, { tone: ChannelTone } | undefined>,
  options?: { localDeployed?: boolean },
): string | null {
  const localDeployed = options?.localDeployed ?? true;
  for (const row of rows) {
    if (!isRouteParticipating(row, localDeployed)) continue;
    if (statusById[row.id]?.tone === "ok") return row.id;
  }
  return null;
}

/** 判断单行是否处于异常状态（仅计入实际参与路由的启用渠道，含本地）。 */
function isAbnormalRoute(
  row: RouteRowLike,
  localDeployed: boolean,
  health?: Record<string, RouteHealth>,
  localState?: string,
): boolean {
  if (!isRouteParticipating(row, localDeployed)) return false;
  const hs = health?.[row.id]?.state;
  if (hs === "failed" || hs === "cooldown" || hs === "half_open") return true;
  if (row.id === LOCAL_ROUTE_ID && (localState === "failed" || localState === "cooldown")) return true;
  return false;
}

/** 计算路由统计、序号映射与冷启动快通道生效状态：第一路由优先使用后端 primary_route。 */
export function computeRouteMetrics(
  rows: RouteRowLike[],
  options?: {
    localDeployed?: boolean;
    primaryRoute?: PrimaryRoute | null;
    health?: Record<string, RouteHealth>;
    localState?: string;
  },
) {
  const localDeployed = options?.localDeployed ?? true;
  const primaryRoute = options?.primaryRoute;
  const participatingRows = rows.filter((r) => isRouteParticipating(r, localDeployed));
  const abnormalCount = rows.filter((r) =>
    isAbnormalRoute(r, localDeployed, options?.health, options?.localState),
  ).length;
  const orderLabels: Record<string, string> = {};
  let nextNum = 0;
  for (const r of rows) {
    orderLabels[r.id] = isRouteParticipating(r, localDeployed) ? String(++nextNum) : "—";
  }
  const disabledCount = rows.filter((r) =>
    r.id === LOCAL_ROUTE_ID ? !r.inRoute : !r.inRoute || !r.channel?.enabled,
  ).length;
  const localUndeployed = rows.some(
    (r) => r.id === LOCAL_ROUTE_ID && r.inRoute && !localDeployed,
  );
  const firstEnabledId =
    primaryRoute && typeof primaryRoute.kind === "string"
      ? primaryRoute.kind === "none"
        ? null
        : primaryRoute.id || null
      : (participatingRows[0]?.id ?? null);
  const localFirst =
    primaryRoute && typeof primaryRoute.kind === "string"
      ? primaryRoute.kind === "local"
      : firstEnabledId === LOCAL_ROUTE_ID;
  const hasAvailableCloud = participatingRows.some(
    (r) => r.id !== LOCAL_ROUTE_ID && Boolean(r.channel?.has_key),
  );
  return {
    enabledCount: participatingRows.length,
    activeRouteCount: participatingRows.length,
    abnormalCount,
    totalCount: rows.length,
    disabledCount,
    localUndeployed,
    orderLabels,
    firstEnabledId,
    localFirst,
    hasAvailableCloud,
    fastlaneEffective: localFirst && hasAvailableCloud,
  };
}

/** 渠道页顶部统计一句话摘要。 */
export function formatRouteSummary(
  metrics: {
    activeRouteCount: number;
    abnormalCount?: number;
    totalCount: number;
    disabledCount: number;
    localUndeployed: boolean;
  },
  en: boolean,
): string {
  const notes: string[] = [];
  if (metrics.disabledCount > 0) {
    notes.push(en ? `${metrics.disabledCount} disabled` : `${metrics.disabledCount} 个停用`);
  }
  if (metrics.localUndeployed) {
    notes.push(en ? "local not deployed" : "本地未部署");
  }
  const suffix = notes.length > 0 ? (en ? ` (${notes.join(", ")})` : `（${notes.join("，")}）`) : "";
  const abnormalCount = metrics.abnormalCount ?? 0;
  if (abnormalCount > 0) {
    return en
      ? `${metrics.activeRouteCount} active, ${abnormalCount} degraded${suffix}`
      : `${metrics.activeRouteCount} 个渠道在用，${abnormalCount} 个异常${suffix}`;
  }
  return en
    ? `${metrics.activeRouteCount} active · ${metrics.totalCount} total${suffix}`
    : `${metrics.activeRouteCount} 个渠道在用 · 共 ${metrics.totalCount} 个${suffix}`;
}

/** 生成服务端推送签名：覆盖会改变列表渲染或徽标的全部字段。 */
export function channelPushSignature(input: {
  routeOrder?: string[];
  coldStartFastlane?: boolean;
  channels?: ChannelView[];
}): string {
  const chParts = (input.channels || []).map((c) => {
    const detectedEntries = c.detected
      ? Object.entries(c.detected).sort(([a], [b]) => a.localeCompare(b))
      : [];
    return [
      c.id,
      c.enabled ? 1 : 0,
      c.model || "",
      c.has_key ? 1 : 0,
      c.label || "",
      c.protocol || "",
      c.base_url || "",
      c.kind || "",
      detectedEntries.map(([m, p]) => `${m}=${p}`).join(","),
    ].join("\u001f");
  });
  return [
    Boolean(input.coldStartFastlane) ? "1" : "0",
    (input.routeOrder || []).join(","),
    chParts.join("\u001e"),
  ].join("|");
}
