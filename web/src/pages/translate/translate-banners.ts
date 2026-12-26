import { LOCAL_ROUTE_ID, type ChannelView, type RouteHealth } from "../../llm-types";
import { resolveRouteDegradation, type RouteProblem } from "../../route-degradation";

export interface TranslateBannerSpec {
  kind: "no-source" | "primary-degraded" | "no-channels" | "local-only-info";
  tone: "fault" | "attention";
  reason: string;
  impact?: string;
  action: {
    label: string;
    target: "channels" | "channels:new";
  };
}

export interface PickTranslateBannerInput {
  en: boolean;
  noSourceDisplayError: string | null;
  noSourceResolvedMessage?: string;
  hasCloudChannel: boolean;
  routing: string;
  routeOrder: readonly string[];
  channels: readonly ChannelView[];
  routeHealth: Record<string, RouteHealth | undefined>;
  nowMs?: number;
}

function formatCooldownImpact(
  retryAt: string | undefined,
  nowMs: number,
  en: boolean,
): string {
  if (retryAt) {
    const ts = Date.parse(retryAt);
    if (Number.isFinite(ts) && ts > nowMs) {
      const leftSec = Math.max(1, Math.ceil((ts - nowMs) / 1000));
      if (leftSec < 60) {
        return en
          ? `Retrying primary channel in ~${leftSec} s`
          : `约 ${leftSec} 秒后重试主渠道`;
      }
      const mins = Math.floor(leftSec / 60);
      const secs = leftSec % 60;
      if (secs === 0) {
        return en
          ? `Retrying primary channel in ~${mins} min`
          : `约 ${mins} 分后重试主渠道`;
      }
      return en
        ? `Retrying primary channel in ~${mins} min ${secs} s`
        : `约 ${mins} 分 ${secs} 秒后重试主渠道`;
    }
  }
  return en
    ? "Primary channel is cooling down and will retry later"
    : "主渠道冷却中，稍后重试";
}

function formatProblemImpact(
  problem: RouteProblem,
  retryAt: string | undefined,
  nowMs: number,
  en: boolean,
): string {
  switch (problem) {
    case "cooldown":
      return formatCooldownImpact(retryAt, nowMs, en);
    case "half_open":
      return en ? "Waiting to try recovery" : "正在等待试探恢复";
    case "no_key":
      return en ? "Primary channel has no API Key" : "主渠道未填 API Key";
    case "failed":
      return en ? "Primary channel is unavailable" : "主渠道当前不可用";
  }
}

function isLocalModelUnavailable(
  localHealth: RouteHealth | undefined,
): boolean {
  if (!localHealth) return true;
  if (localHealth.state === "disabled") return true;
  if (localHealth.last_error === "install_engine_and_model_first") return true;
  return localHealth.state === "failed" || localHealth.state === "cooldown";
}

/**
 * Pure selector deciding which top banner (if any) the Translate page displays.
 * Reuses resolveRouteDegradation so half_open, cooldown, failed, and no_key states
 * consistently report the actual serving route.
 */
export function pickTranslateBanner(
  input: PickTranslateBannerInput,
): TranslateBannerSpec | null {
  const {
    en,
    noSourceDisplayError,
    noSourceResolvedMessage,
    hasCloudChannel,
    routing,
    routeOrder,
    channels,
    routeHealth,
    nowMs = Date.now(),
  } = input;

  if (noSourceDisplayError) {
    return {
      kind: "no-source",
      tone: "fault",
      reason:
        !hasCloudChannel && noSourceDisplayError === "install_engine_and_model_first"
          ? en
            ? "No translation source is available yet: local model is not installed and no cloud channel is configured."
            : "还没有可用的翻译来源：本地模型尚未安装，也没有配置云端渠道。"
          : noSourceResolvedMessage || noSourceDisplayError,
      action: {
        label: hasCloudChannel
          ? en
            ? "View channels"
            : "查看渠道"
          : en
            ? "Add channel"
            : "添加渠道",
        target: hasCloudChannel ? "channels" : "channels:new",
      },
    };
  }

  const localLabel = en ? "Local model" : "本地模型";
  const degradation = resolveRouteDegradation({
    routeOrder,
    channels,
    health: routeHealth,
    localLabel,
  });

  if (degradation.problem !== null && degradation.serving !== null && degradation.primary) {
    return {
      kind: "primary-degraded",
      tone: "attention",
      reason: en
        ? `Primary channel ${degradation.primary.label} failed to connect, switched to ${degradation.serving.label}.`
        : `主渠道 ${degradation.primary.label} 连接失败，已自动改用 ${degradation.serving.label}。`,
      impact: formatProblemImpact(degradation.problem, degradation.retryAt, nowMs, en),
      action: {
        label: en ? "View channels" : "查看渠道",
        target: "channels",
      },
    };
  }

  if (degradation.primary !== null && degradation.serving === null) {
    return {
      kind: "no-channels",
      tone: "fault",
      reason: en ? "No available translation channels" : "没有可用的翻译渠道",
      impact: en
        ? "Add a cloud channel, or deploy the local model"
        : "添加一个云端渠道，或部署本地模型",
      action: hasCloudChannel
        ? { label: en ? "View channels" : "查看渠道", target: "channels" }
        : { label: en ? "Add channel" : "添加渠道", target: "channels:new" },
    };
  }

  if (!hasCloudChannel) {
    const localUnavailable =
      isLocalModelUnavailable(routeHealth[LOCAL_ROUTE_ID]) || degradation.serving === null;
    if (localUnavailable) {
      return {
        kind: "no-channels",
        tone: "fault",
        reason: en ? "No available translation channels" : "没有可用的翻译渠道",
        impact: en
          ? "Add a cloud channel, or deploy the local model"
          : "添加一个云端渠道，或部署本地模型",
        action: {
          label: en ? "Add channel" : "添加渠道",
          target: "channels:new",
        },
      };
    }
    if (routing !== "local-only") {
      return {
        kind: "local-only-info",
        tone: "attention",
        reason: en
          ? "No cloud channel configured. Translations use the local model."
          : "尚未配置云端渠道，当前由本地模型翻译",
        action: {
          label: en ? "Add channel" : "添加渠道",
          target: "channels:new",
        },
      };
    }
  }

  return null;
}
