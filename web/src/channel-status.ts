// 渠道页与编辑抽屉共用的纯逻辑：状态推导、错误翻译与分级、参数自适应文案、脏检查、C2 覆盖字段、推送签名、测试快照。
import { resolveError } from "@shared/design-system/errors";
import "./manager-errors";
import {
  LOCAL_ROUTE_ID,
  type ChannelDraft,
  type ChannelKind,
  type ChannelProbeOverrides,
  type ChannelTestResult,
  type ChannelView,
  type RouteHealth,
} from "./llm-types";
import type { PrimaryRoute } from "./types";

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
  model?: string;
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
  temperatureSet?: boolean;
  temperature?: number;
}

const TRANSIENT_ERROR_CODES = new Set([
  "cloud_rate_limited",
  "cloud_connection_failed",
  "rate_limited",
  "networkError",
  "operation_failed",
  "runtime_cooldown",
]);

/**
 * 约定 E1 严重度分级：
 * - "error"（红）：需要用户动手（拒绝访问、额度不足、Key 无效、参数不支持、配置/地址错误、非 408/429 的 4xx）。
 * - "warn"（黄）：会自愈（限流、临时网络/上游 5xx、408、429、529）。
 */
export function classifyChannelErrorTone(code?: string): "error" | "warn" {
  const c = (code || "").trim();
  if (!c) return "error";
  if (TRANSIENT_ERROR_CODES.has(c)) return "warn";
  const httpMatch = /^(?:http_|HTTP_|DEEPL_HTTP_)(\d{3})$/.exec(c);
  if (httpMatch) {
    const status = Number(httpMatch[1]);
    if (status === 408 || status === 429 || status >= 500) return "warn";
    return "error";
  }
  return "error";
}

function extractTextFromJsonObject(obj: unknown): string {
  if (!obj || typeof obj !== "object") return "";
  const rec = obj as Record<string, unknown>;
  const nestedErr = rec.error;
  if (nestedErr && typeof nestedErr === "object") {
    const msg = (nestedErr as Record<string, unknown>).message;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  }
  if (typeof rec.message === "string" && rec.message.trim()) return rec.message.trim();
  if (typeof nestedErr === "string" && nestedErr.trim()) return nestedErr.trim();
  if (typeof rec.detail === "string" && rec.detail.trim()) return rec.detail.trim();
  if (typeof rec.error_description === "string" && rec.error_description.trim()) {
    return rec.error_description.trim();
  }
  return "";
}

function unescapeJsonStringFragment(raw: string): string {
  return raw
    .replace(/\\n/g, " ")
    .replace(/\\r/g, " ")
    .replace(/\\t/g, " ")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

/** 清理上游错误摘要：如果上游仍透出原始 JSON/HTML，则先提取人话文本，最后压平空白并截断前 200 个 Unicode 字符。 */
export function normalizeErrorDetail(detail?: string | null): string {
  let clean = (detail || "").trim();
  if (!clean) return "";

  if (/^<!doctype\b|^<html\b/i.test(clean)) {
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(clean);
    if (titleMatch?.[1]) {
      clean = titleMatch[1];
    } else {
      clean = clean
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ");
    }
  } else if (clean.startsWith("{") || clean.startsWith("[")) {
    let extracted = "";
    try {
      extracted = extractTextFromJsonObject(JSON.parse(clean));
    } catch {
      const msgMatch =
        /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(clean) ||
        /"detail"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(clean) ||
        /"error_description"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(clean) ||
        /"error"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(clean);
      if (msgMatch?.[1]) {
        extracted = unescapeJsonStringFragment(msgMatch[1]);
      }
    }
    clean = extracted;
  }

  clean = clean.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const chars = Array.from(clean);
  return chars.length > 200 ? chars.slice(0, 200).join("") : clean;
}

/** 抽屉和列表页共用的探测/路由错误翻译：全部走 resolveError，并按需附加 E2 提取后的人话 detail。 */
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

/** 统一输出「渠道 · 模型」标签（DeepL 显示「渠道 · DeepL」）。 */
export function formatChannelModelLabel(
  channelLabel: string | undefined,
  model: string | undefined,
  en: boolean,
  kind?: ChannelKind,
): string {
  const ch = (channelLabel || "").trim() || (en ? "Channel" : "渠道");
  if (kind === "deepl") return `${ch} · DeepL`;
  const m = (model || "").trim();
  return m ? `${ch} · ${m}` : ch;
}

export interface DrawerTestResultText {
  text: string;
  title: string;
}

/** 生成渠道抽屉底栏的紧凑测试结果文案（省略「渠道 · 模型」前缀）与完整 tooltip。 */
export function formatDrawerTestResult(input: {
  testing?: boolean;
  cancelled?: boolean;
  result?: { ok: boolean; latency_ms: number; protocol?: string; error?: string; detail?: string };
  targetLabel: string;
  protocolName?: string;
  lang: "en" | "zh-CN";
}): DrawerTestResultText | null {
  const { testing, cancelled, result, targetLabel, protocolName, lang } = input;
  const en = lang === "en";
  if (testing) {
    return {
      text: en ? "Testing…" : "正在测试…",
      title: en ? `Testing ${targetLabel}…` : `正在测试 ${targetLabel}…`,
    };
  }
  if (cancelled) {
    return {
      text: en ? "Test cancelled" : "已取消测试",
      title: en ? "Test cancelled" : "已取消测试",
    };
  }
  if (!result) return null;
  if (result.ok) {
    const compact = `${en ? "Works" : "可用"} · ${result.latency_ms} ms${protocolName ? ` · ${protocolName}` : ""}`;
    return {
      text: compact,
      title: `${targetLabel}：${compact}`,
    };
  }
  const fullError = probeErrorMessage(result.error, lang, result.detail);
  const shortReason = (result.error ? resolveError(result.error, lang).message : "").trim();
  const compactReason = shortReason ? shortReason.split(/[，。,；;]|\.\s+|\.$/)[0].trim() : "";
  const text = compactReason
    ? `${en ? "Test failed" : "测试未通过"}${en ? `: ${compactReason}` : `：${compactReason}`}`
    : en
      ? "Test failed"
      : "测试未通过";
  return {
    text,
    title: `${targetLabel}：${fullError || (en ? "Test failed" : "测试未通过")}`,
  };
}

export interface ChannelRowFeedback {
  tone: "ok" | "warn" | "error";
  text: string;
  detail?: string;
  at: number;
}

/** 根据测试结果生成与列表行内「测试」一致的反馈对象。 */
export function buildTestRowFeedback(
  ch: Pick<ChannelView, "label" | "model" | "kind">,
  outcome: SessionTestOutcome,
  lang: "en" | "zh-CN",
): ChannelRowFeedback {
  const en = lang === "en";
  const target = formatChannelModelLabel(ch.label, outcome.model ?? ch.model, en, ch.kind);
  if (outcome.ok) {
    return {
      tone: "ok",
      text: `${target}：${en ? "Works" : "可用"} · ${outcome.latency_ms} ms${outcome.sample ? ` ·「${outcome.sample}」` : ""}`,
      at: outcome.at,
    };
  }
  const msg = probeErrorMessage(outcome.error, lang, outcome.detail);
  return {
    tone: classifyChannelErrorTone(outcome.error),
    text: `${target}：${msg}`,
    detail: normalizeErrorDetail(outcome.detail) || msg,
    at: outcome.at,
  };
}

/** 将抽屉保存时携带的最近一次测试结果回写到列表行 tests 与 rowFeedback 状态。 */
export function applySavedChannelTest(
  prev: {
    tests: Record<string, SessionTestOutcome>;
    rowFeedback: Record<string, ChannelRowFeedback>;
  },
  saved: ChannelView,
  outcome: SessionTestOutcome | undefined,
  lang: "en" | "zh-CN",
): {
  tests: Record<string, SessionTestOutcome>;
  rowFeedback: Record<string, ChannelRowFeedback>;
} {
  if (!outcome) return prev;
  const savedModel = saved.kind === "deepl" ? "" : (saved.model || "").trim();
  const testedModel = saved.kind === "deepl" ? "" : (outcome.model ?? saved.model ?? "").trim();
  if (savedModel !== testedModel) return prev;
  return {
    tests: { ...prev.tests, [saved.id]: outcome },
    rowFeedback: {
      ...prev.rowFeedback,
      [saved.id]: buildTestRowFeedback(saved, outcome, lang),
    },
  };
}

const ADAPTATION_LABELS: Record<string, { zh: string; en: string }> = {
  omit_temperature: {
    zh: "该模型不支持自定义温度，已自动省略",
    en: "Custom temperature is unsupported and omitted automatically",
  },
  max_completion_tokens: {
    zh: "已自动改用 max_completion_tokens",
    en: "Switched to max_completion_tokens automatically",
  },
  omit_thinking: {
    zh: "该模型不支持思考开关参数，已自动省略",
    en: "Thinking toggle parameter is unsupported and omitted automatically",
  },
  thinking_level: {
    zh: "已自动改用 thinkingLevel 参数",
    en: "Switched to thinkingLevel automatically",
  },
};

/** 模型条目 adaptations 字段的一行灰字说明。 */
export function formatAdaptationNote(adaptations: string[] | undefined, en: boolean): string {
  if (!adaptations || adaptations.length === 0) return "";
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const raw of adaptations) {
    const key = raw.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const meta = ADAPTATION_LABELS[key];
    parts.push(meta ? (en ? meta.en : meta.zh) : key);
  }
  if (!parts.length) return "";
  return en ? `Auto-adapted: ${parts.join("; ")}` : `已自动适配：${parts.join("；")}`;
}

/** 冷启动快通道禁用时的直接阻塞原因。 */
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
    return en ? "Move the local model to the first enabled route" : "先将本地模型设为首个已启用路由";
  }
  if (!hasAvailableCloud) {
    return en ? "Add and enable a cloud channel with an API key" : "先添加并启用一个已填 Key 的云端渠道";
  }
  return "";
}

/** 合并并去重两个 adaptations 列表。 */
export function mergeAdaptations(existing?: string[], added?: string[]): string[] | undefined {
  if (!existing?.length && !added?.length) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...(existing || []), ...(added || [])]) {
    const v = raw.trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out.length ? out : undefined;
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

/** 格式化渠道的只读并发状态灰字：带 active 时「在飞 a / 上限 n · 排队 m」，否则「并发 n · 排队 m」。已停用/DeepL 隐藏上限；带 now 时显示并发降档倒计时。 */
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
      const cd = formatCountdown(health.limit_cooldown_until, options.now);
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

/** 计算路由统计、序号映射与冷启动快通道生效状态：第一路由优先使用后端 primary_route。 */
export function computeRouteMetrics(
  rows: RouteRowLike[],
  options?: { localDeployed?: boolean; primaryRoute?: PrimaryRoute | null },
) {
  const localDeployed = options?.localDeployed ?? true;
  const primaryRoute = options?.primaryRoute;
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
  const bp = base.params || { temperature: 0, temperature_set: false, max_tokens: 0, disable_thinking: true };
  const dp = draft.params || { temperature: 0, temperature_set: false, max_tokens: 0, disable_thinking: true };
  const baseTempSet = Boolean(bp.temperature_set);
  const draftTempSet = Boolean(dp.temperature_set);
  if (baseTempSet !== draftTempSet) return true;
  if (draftTempSet && bp.temperature !== dp.temperature) return true;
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
  const tempSet = Boolean(draft.params?.temperature_set);
  return {
    kind: draft.kind,
    protocol: draft.kind === "llm" ? draft.protocol : "",
    baseUrl: draft.base_url.trim(),
    key: keyInput.trim(),
    model: draft.kind === "llm" ? (model ?? draft.model).trim() : "",
    temperatureSet: tempSet,
    temperature: tempSet ? clampTemperature(draft.params?.temperature ?? 0) : 0,
  };
}

export function isTestSnapshotEqual(a: TestSnapshot | undefined, b: TestSnapshot): boolean {
  if (!a) return false;
  return (
    a.kind === b.kind &&
    a.protocol === b.protocol &&
    a.baseUrl === b.baseUrl &&
    a.key === b.key &&
    a.model === b.model &&
    Boolean(a.temperatureSet) === Boolean(b.temperatureSet) &&
    (!a.temperatureSet || a.temperature === b.temperature)
  );
}

/** 最大输出 Token 限制在 0 到 65536 之间。 */
export function clampMaxTokens(raw: string | number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(65536, Math.round(n)));
}

/** 温度限制在 0 到 2 之间，保留两位小数。 */
export function clampTemperature(raw: string | number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.round(Math.max(0, Math.min(2, n)) * 100) / 100;
}
