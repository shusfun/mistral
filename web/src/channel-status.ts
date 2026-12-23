// 渠道页与编辑抽屉共用的纯逻辑：状态推导、错误翻译、脏检查、C2 覆盖字段、推送签名、测试快照。
import { resolveError } from "@shared/design-system/errors";
import "./manager-errors";
import {
  LOCAL_ROUTE_ID,
  type ChannelDraft,
  type ChannelProbeOverrides,
  type ChannelTestResult,
  type ChannelView,
  type RouteHealth,
} from "./llm-types";

/** 冷却倒计时（纯函数，避免引入 api/design-system 运行时）。 */
function formatCountdown(untilIso: string | undefined, now: number): string {
  if (!untilIso) return "";
  const ts = Date.parse(untilIso);
  if (!Number.isFinite(ts)) return "";
  const left = Math.max(0, Math.ceil((ts - now) / 1000));
  if (left >= 60) return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  return `${left}s`;
}

export type ChannelTone = "ok" | "warn" | "error" | "off" | "info" | "busy";

export interface LastTestSummary {
  ok: boolean;
  /** 毫秒时间戳；后端没记测试时间时为 NaN。 */
  at: number;
  latency?: number;
  error?: string;
  detail?: string;
}

export interface SessionTestOutcome extends ChannelTestResult {
  at: number;
  model?: string;
}

export interface RouteRowLike {
  id: string;
  inRoute: boolean;
  channel?: ChannelView;
}

export interface TestSnapshot {
  kind: string;
  protocol: string;
  baseUrl: string;
  key: string;
  model: string;
}

/** 清理上游错误摘要：压平空白并截断前 200 个 Unicode 字符。 */
export function normalizeErrorDetail(detail?: string | null): string {
  const clean = (detail || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const chars = Array.from(clean);
  return chars.length > 200 ? chars.slice(0, 200).join("") : clean;
}

/** 抽屉和列表页共用的探测/路由错误翻译：全部走 resolveError，并按需附加 C1 的 detail。 */
export function probeErrorMessage(
  code: string | undefined,
  lang: "en" | "zh-CN",
  detail?: string,
): string {
  const c = (code || "").trim() || "operation_failed";
  const resolved = resolveError(c, lang);
  const cleanDetail = normalizeErrorDetail(detail);
  if (!cleanDetail || cleanDetail === resolved.message || cleanDetail === c) {
    return resolved.message;
  }
  return lang === "en" ? `${resolved.message} (${cleanDetail})` : `${resolved.message}（${cleanDetail}）`;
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
        }
      : null;
  if (!fromItem) return fromSession;
  if (!fromSession) return fromItem;
  return !(fromItem.at > fromSession.at) ? fromSession : fromItem;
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
    return { tone: "warn", text: en ? "No key" : "缺少 Key" };
  }
  if (health?.state === "cooldown") {
    const cd = formatCountdown(health.until, now);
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
    return {
      tone: "warn",
      text: en ? "Last test failed" : "上次测试未通过",
      detail: normalizeErrorDetail(lastTest.detail) || undefined,
    };
  }
  return { tone: "ok", text: en ? "Ready" : "正常" };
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
  now: number;
  en: boolean;
}): { tone: ChannelTone; text: string; sub: string; detail?: string } {
  const { hasModel, hasEngine, autoStart, state, stateLabel, error, health, backend, now, en } = input;
  const lang = en ? "en" : "zh-CN";
  const detail = normalizeErrorDetail(health?.last_error_detail) || undefined;
  const backendText = backend ? backend.toUpperCase() : en ? "Auto backend" : "自动后端";
  const errCode = health?.last_error || error;
  const errText = errCode ? resolveError(errCode, lang).message : "";

  if (!hasModel || !hasEngine) {
    return {
      tone: "off",
      text: en ? "Not deployed" : "未部署",
      sub: en ? "Skipped until a model is installed" : "装好模型前会跳过",
      detail,
    };
  }
  if (health?.state === "cooldown" || state === "cooldown") {
    const cd = formatCountdown(health?.until, now);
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

/** 计算路由统计、序号映射与冷启动快通道生效状态：序号与统计都只算真正参与路由的行。 */
export function computeRouteMetrics(
  rows: RouteRowLike[],
  options?: { localDeployed?: boolean },
) {
  const localDeployed = options?.localDeployed ?? true;
  const participatingRows = rows.filter((r) => isRouteParticipating(r, localDeployed));
  const orderLabels: Record<string, string> = {};
  let nextNum = 0;
  for (const r of rows) {
    orderLabels[r.id] = isRouteParticipating(r, localDeployed) ? String(++nextNum) : "–";
  }
  const disabledCount = rows.filter((r) =>
    r.id === LOCAL_ROUTE_ID ? !r.inRoute : !r.inRoute || !r.channel?.enabled,
  ).length;
  const localUndeployed = rows.some(
    (r) => r.id === LOCAL_ROUTE_ID && r.inRoute && !localDeployed,
  );
  const firstEnabledId = participatingRows[0]?.id ?? null;
  const localFirst = firstEnabledId === LOCAL_ROUTE_ID;
  const hasAvailableCloud = participatingRows.some(
    (r) => r.id !== LOCAL_ROUTE_ID && Boolean(r.channel?.has_key),
  );
  return {
    enabledCount: participatingRows.length,
    activeRouteCount: participatingRows.length,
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
  return en
    ? `${metrics.activeRouteCount} active · ${metrics.totalCount} total${suffix}`
    : `路由 ${metrics.activeRouteCount} 个生效 · 共 ${metrics.totalCount} 个${suffix}`;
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

/** 逐字段判断渠道表单是否有未保存修改（不用 JSON.stringify）。 */
export function isChannelDraftDirty(
  base: ChannelDraft,
  draft: ChannelDraft,
  keyInput: string,
  clearKey: boolean,
): boolean {
  if (keyInput !== "" || clearKey) return true;
  if (base.label !== draft.label) return true;
  if (base.kind !== draft.kind) return true;
  if (base.protocol !== draft.protocol) return true;
  if (base.base_url !== draft.base_url) return true;
  if (base.model !== draft.model) return true;
  if (base.enabled !== draft.enabled) return true;
  const bp = base.params || { temperature: 0, max_tokens: 0, disable_thinking: true };
  const dp = draft.params || { temperature: 0, max_tokens: 0, disable_thinking: true };
  if (bp.temperature !== dp.temperature) return true;
  if (bp.max_tokens !== dp.max_tokens) return true;
  if (bp.disable_thinking !== dp.disable_thinking) return true;
  return false;
}

/** 编辑已有渠道时，提取 C2 探测覆盖字段。有任一连接字段改动时返回覆盖对象，否则返回 undefined。 */
export function getConnectionOverrides(
  base: ChannelView | undefined,
  draft: ChannelDraft,
  keyInput: string,
): ChannelProbeOverrides | undefined {
  if (!base?.id) return undefined;
  const baseUrl = draft.base_url.trim();
  const key = keyInput.trim();
  const baseProto = base.protocol || "auto";
  const changed =
    draft.kind !== base.kind ||
    (draft.kind === "llm" && draft.protocol !== baseProto) ||
    baseUrl !== (base.base_url || "").trim() ||
    key !== "";
  if (!changed) return undefined;
  const overrides: ChannelProbeOverrides = {
    kind: draft.kind,
    base_url: baseUrl,
    ...(draft.kind === "llm" ? { protocol: draft.protocol } : {}),
  };
  if (key) overrides.api_key = key;
  return overrides;
}

/** 生成测试快照：底栏结论只在当前配置与测试时完全一致时显示。 */
export function buildTestSnapshot(
  draft: ChannelDraft,
  keyInput: string,
  model?: string,
): TestSnapshot {
  return {
    kind: draft.kind,
    protocol: draft.kind === "llm" ? draft.protocol : "",
    baseUrl: draft.base_url.trim(),
    key: keyInput.trim(),
    model: draft.kind === "llm" ? (model ?? draft.model).trim() : "",
  };
}

export function isTestSnapshotEqual(a: TestSnapshot | undefined, b: TestSnapshot): boolean {
  if (!a) return false;
  return (
    a.kind === b.kind &&
    a.protocol === b.protocol &&
    a.baseUrl === b.baseUrl &&
    a.key === b.key &&
    a.model === b.model
  );
}

/** 最大输出 Token 限制在 0 到 65536 之间。 */
export function clampMaxTokens(raw: string | number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(65536, Math.round(n)));
}
