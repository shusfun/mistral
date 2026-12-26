// 渠道页展示纯函数：状态映射、最近测试摘要、故障横幅模型、本地未部署门禁。
import { formatRelative, formatRelativeTitle } from "@shared/design-system/format";
import { LOCAL_ROUTE_ID, type ChannelKind, type RouteHealth } from "../../llm-types";
import type { StatusState } from "../../ui/status-text";
import { formatChannelModelLabel, probeErrorMessage } from "./channel-errors";
import {
  isRouteParticipating,
  servingRouteId,
  type ChannelTone,
  type LastTestSummary,
  type RouteRowLike,
} from "./channel-route";

export interface FaultBannerModel {
  routeId: string;
  isLocal: boolean;
  primaryLabel: string;
  fallbackLabel?: string;
  failures?: number;
  retryInSeconds?: number;
  tone: "fault" | "attention";
  reason: string;
  impact: string;
  actionLabel: string;
}

export interface LocalRowControls {
  switchDisabled: boolean;
  showDeployLink: boolean;
  statusText: string;
  deployLabel: string;
}

export interface LastTestDisplay {
  text: string;
  title: string;
  untested: boolean;
}

/** 内部 ChannelTone 映射为公共 StatusText 的 state。 */
export function toneToStatusState(tone: ChannelTone): StatusState {
  switch (tone) {
    case "ok":
      return "ok";
    case "warn":
      return "attention";
    case "error":
      return "fault";
    case "busy":
    case "info":
      return "active";
    case "off":
      return "off";
  }
}

/** 仅当渠道名称与类型展示名不同时显示类型标签，避免「本地模型 [本地模型]」重复。 */
export function shouldShowKindTag(name: string, kindLabel: string): boolean {
  const n = name.trim();
  const k = kindLabel.trim();
  if (!k) return false;
  return n.toLowerCase() !== k.toLowerCase();
}

/** 渠道列表行内唯一类型标签文案（协议已挪至抽屉与「…→详情」）。 */
export function formatChannelRowTypeTag(
  isLocal: boolean,
  kind: ChannelKind | undefined,
  en: boolean,
): string {
  if (isLocal) return en ? "Local model" : "本地模型";
  if (kind === "deepl") return "DeepL";
  return en ? "Cloud LLM" : "云端大模型";
}

/** 格式化列表「最近测试」单元格：写明哪一次与结果，悬停给出绝对时间与详情。 */
export function formatLastTestSummary(
  test: LastTestSummary | null | undefined,
  options: {
    channelLabel?: string;
    model?: string;
    kind?: ChannelKind;
    en: boolean;
    now?: number;
  },
): LastTestDisplay {
  const { en, now = Date.now(), channelLabel, model, kind } = options;
  if (!test) {
    const empty = en ? "Not tested" : "未测试";
    return { text: empty, title: empty, untested: true };
  }
  const fmtLang = en ? "en" : "zh";
  const errLang = en ? "en" : "zh-CN";
  const hasTime = Number.isFinite(test.at);
  const safeNow = hasTime ? Math.max(now, test.at) : now;
  const when = hasTime ? formatRelative(test.at, fmtLang, safeNow) : "";
  const absTitle = hasTime ? formatRelativeTitle(test.at, fmtLang) : "";
  const resultLabel = test.ok ? (en ? "OK" : "正常") : en ? "Failed" : "失败";
  const text = when ? `${when} · ${resultLabel}` : resultLabel;
  const latency =
    test.ok && typeof test.latency === "number" && test.latency > 0
      ? `${Math.round(test.latency)} ms`
      : "";
  const target = channelLabel ? formatChannelModelLabel(channelLabel, test.model ?? model, en, kind) : "";
  const errMsg = !test.ok && test.error ? probeErrorMessage(test.error, errLang, test.detail) : "";
  const titleParts = [absTitle, target, resultLabel, latency, errMsg].filter(Boolean);
  return {
    text,
    title: titleParts.join(" · ") || text,
    untested: false,
  };
}

/** 本地模型行操作门禁：未部署时禁用开关并展示「去部署」链接。 */
export function getLocalRowControls(localDeployed: boolean, en: boolean): LocalRowControls {
  if (!localDeployed) {
    return {
      switchDisabled: true,
      showDeployLink: true,
      statusText: en ? "Not deployed" : "未部署",
      deployLabel: en ? "Go deploy" : "去部署",
    };
  }
  return {
    switchDisabled: false,
    showDeployLink: false,
    statusText: "",
    deployLabel: en ? "Manage deployments" : "管理部署",
  };
}

function labelForRoute(row: RouteRowLike, en: boolean): string {
  if (row.id === LOCAL_ROUTE_ID) return en ? "Local model" : "本地模型";
  return row.channel?.label || row.channel?.base_url || row.id;
}

/** 取错误文案的首段短语用于列表行内展示，完整说明保留在 title。 */
export function compactErrorPhrase(msg: string): string {
  const trimmed = msg.trim();
  if (!trimmed) return "";
  return trimmed.split(/[，。,；;]|\.\s+|\.$/)[0].trim() || trimmed;
}

function buildFallbackStatusById(
  rows: RouteRowLike[],
  health: Record<string, RouteHealth>,
  localDeployed: boolean,
): Record<string, { tone: ChannelTone }> {
  const out: Record<string, { tone: ChannelTone }> = {};
  for (const row of rows) {
    if (!isRouteParticipating(row, localDeployed)) {
      out[row.id] = { tone: "off" };
      continue;
    }
    if (row.id !== LOCAL_ROUTE_ID && row.channel && !row.channel.has_key) {
      out[row.id] = { tone: "error" };
      continue;
    }
    const s = health[row.id]?.state;
    if (s === "cooldown" || s === "half_open") {
      out[row.id] = { tone: "warn" };
    } else if (s === "failed") {
      out[row.id] = { tone: "error" };
    } else if (s === "disabled") {
      out[row.id] = { tone: "off" };
    } else {
      out[row.id] = { tone: "ok" };
    }
  }
  return out;
}

/** 根据 route_health 生成主区顶部 FaultBanner 模型；全部正常时返回 null。 */
export function deriveFaultBannerModel(input: {
  rows: RouteRowLike[];
  health: Record<string, RouteHealth>;
  statusById?: Record<string, { tone: ChannelTone } | undefined>;
  localDeployed: boolean;
  now: number;
  en: boolean;
}): FaultBannerModel | null {
  const { rows, health, statusById, localDeployed, now, en } = input;
  const participating = rows.filter((r) => isRouteParticipating(r, localDeployed));
  if (participating.length === 0) return null;

  const primary = participating[0];
  const ph = health[primary.id];
  if (!ph || (ph.state !== "cooldown" && ph.state !== "failed" && ph.state !== "half_open")) {
    return null;
  }

  const effectiveStatus = statusById ?? buildFallbackStatusById(participating, health, localDeployed);
  const servingId = servingRouteId(participating, effectiveStatus, { localDeployed });
  const fallback =
    servingId && servingId !== primary.id ? participating.find((r) => r.id === servingId) : undefined;

  const primaryLabel = labelForRoute(primary, en);
  const fallbackLabel = fallback ? labelForRoute(fallback, en) : undefined;
  const failures =
    typeof ph.failures === "number" && Number.isFinite(ph.failures) && ph.failures > 0
      ? Math.floor(ph.failures)
      : undefined;

  let retryInSeconds: number | undefined;
  if ((ph.state === "cooldown" || ph.state === "half_open") && ph.until) {
    const ts = Date.parse(ph.until);
    if (Number.isFinite(ts)) {
      retryInSeconds = Math.max(0, Math.ceil((ts - now) / 1000));
    }
  }

  const errLang = en ? "en" : "zh-CN";
  const countPart = failures ? (en ? ` (${failures} failures)` : `（${failures} 次）`) : "";
  const switchPart = fallbackLabel
    ? en
      ? `, switched to ${fallbackLabel}`
      : `，已改用 ${fallbackLabel}`
    : "";
  const reason = en
    ? `Primary channel ${primaryLabel} connection failed${countPart}${switchPart}.`
    : `主渠道 ${primaryLabel} 连接失败${countPart}${switchPart}。`;

  const impactParts: string[] = [];
  if (retryInSeconds !== undefined && retryInSeconds > 0) {
    impactParts.push(en ? `Auto-retries in ~${retryInSeconds} s` : `约 ${retryInSeconds} 秒后自动重试`);
  } else if (ph.state === "half_open") {
    impactParts.push(en ? "Waiting to probe retry" : "正在等待探测重试");
  }
  if (ph.last_error) {
    impactParts.push(probeErrorMessage(ph.last_error, errLang, ph.last_error_detail));
  }

  return {
    routeId: primary.id,
    isLocal: primary.id === LOCAL_ROUTE_ID,
    primaryLabel,
    fallbackLabel,
    failures,
    retryInSeconds,
    tone: ph.state === "failed" ? "fault" : "attention",
    reason,
    impact: impactParts.join(" · "),
    actionLabel: en ? "Retry now" : "立即重试",
  };
}
