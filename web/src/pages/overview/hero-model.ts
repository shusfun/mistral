// 总览页 hero 一句话状态卡纯逻辑：三档状态（正常 / 降级 / 无可用渠道）。
// 零 DOM / Preact 运行时依赖，供单测直接覆盖。
import { LOCAL_ROUTE_ID, type ChannelView, type RouteHealth } from "../../llm-types";
import { resolveOverviewMode } from "../../overview-view";
import type { PrimaryRoute } from "../../types";

export type HeroTone = "ok" | "attention" | "fault";
export type HeroAction = "open-translate" | "view-channels" | "add-channel";

export interface OverviewHeroModel {
  tone: HeroTone;
  title: string;
  detail?: string;
  action: HeroAction;
  actionLabel: string;
}

/** 格式化冷却剩余时间为口语化文案（如「40 秒」「1 分 20 秒」）。 */
export function formatRetryCountdown(
  untilIso: string | undefined,
  now: number,
  en: boolean,
): string {
  if (!untilIso) return "";
  const ts = Date.parse(untilIso);
  if (!Number.isFinite(ts) || ts <= now) return "";
  const leftSec = Math.max(1, Math.ceil((ts - now) / 1000));
  if (leftSec < 60) {
    return en ? `${leftSec} s` : `${leftSec} 秒`;
  }
  const mins = Math.floor(leftSec / 60);
  const secs = leftSec % 60;
  if (secs === 0) {
    return en ? `${mins} min` : `${mins} 分`;
  }
  return en ? `${mins} min ${secs} s` : `${mins} 分 ${secs} 秒`;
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

function formatDegradedDetail(
  servingName: string,
  firstHealth: RouteHealth | undefined,
  now: number,
  en: boolean,
): string {
  const cd = formatRetryCountdown(firstHealth?.until, now, en);
  if (cd) {
    return en
      ? `Switched to ${servingName}, retrying in ~${cd}`
      : `已自动改用 ${servingName}，约 ${cd}后重试`;
  }
  if (firstHealth?.state === "half_open") {
    return en
      ? firstHealth.probing
        ? `Switched to ${servingName}, trying recovery now`
        : `Switched to ${servingName}, waiting to try recovery`
      : firstHealth.probing
        ? `已自动改用 ${servingName}，正在试探恢复`
        : `已自动改用 ${servingName}，等待试探恢复`;
  }
  return en
    ? `Switched to ${servingName}`
    : `已自动改用 ${servingName}`;
}

export function resolveOverviewHero(input: {
  routeOrder: readonly string[];
  channels: readonly ChannelView[];
  health: Record<string, RouteHealth>;
  primaryRoute?: PrimaryRoute | null;
  now?: number;
  en: boolean;
}): OverviewHeroModel {
  const { routeOrder, channels, health, primaryRoute, en } = input;
  const now = input.now ?? Date.now();
  const mode = resolveOverviewMode(primaryRoute);

  if (mode === "none") {
    const firstCloud = findConfiguredFirstCloud(routeOrder, channels);
    const firstHealth = firstCloud ? health[firstCloud.id] : undefined;
    const cd = formatRetryCountdown(firstHealth?.until, now, en);
    let detail: string | undefined;
    if (firstCloud && firstHealth?.state === "cooldown") {
      detail = cd
        ? en
          ? `${firstCloud.label} is cooling down, retrying in ~${cd}; no backup channel is ready.`
          : `${firstCloud.label} 正在冷却，约 ${cd}后重试；当前没有可接管的备用渠道。`
        : en
          ? `${firstCloud.label} is cooling down; no backup channel is ready.`
          : `${firstCloud.label} 正在冷却；当前没有可接管的备用渠道。`;
    } else if (firstCloud && firstHealth?.state === "half_open") {
      detail = firstHealth.probing
        ? en
          ? `${firstCloud.label} is trying to recover; no backup channel is ready.`
          : `${firstCloud.label} 正在试探恢复；当前没有可接管的备用渠道。`
        : en
          ? `${firstCloud.label} is waiting to try recovery; no backup channel is ready.`
          : `${firstCloud.label} 等待试探恢复；当前没有可接管的备用渠道。`;
    }
    return {
      tone: "fault",
      title: en ? "No available translation channels" : "没有可用的翻译渠道",
      detail,
      action: "add-channel",
      actionLabel: en ? "Add channel" : "添加渠道",
    };
  }

  const servingName =
    primaryRoute?.label ||
    (mode === "local" ? (en ? "Local model" : "本地模型") : en ? "Channel" : "当前渠道");
  const primaryId = primaryRoute?.id || (mode === "local" ? LOCAL_ROUTE_ID : "");

  const configuredFirstCloud = findConfiguredFirstCloud(routeOrder, channels);
  if (configuredFirstCloud && configuredFirstCloud.id !== primaryId) {
    const firstHealth = health[configuredFirstCloud.id];
    const firstState = firstHealth?.state;
    const isDegraded =
      firstState === "cooldown" ||
      firstState === "half_open" ||
      firstState === "failed" ||
      !configuredFirstCloud.has_key;
    if (isDegraded) {
      return {
        tone: "attention",
        title: en
          ? `Translation works, but primary channel ${configuredFirstCloud.label} failed to connect`
          : `翻译正常，但主渠道 ${configuredFirstCloud.label} 连接失败`,
        detail: formatDegradedDetail(servingName, firstHealth, now, en),
        action: "view-channels",
        actionLabel: en ? "View channels" : "查看渠道",
      };
    }
  }

  return {
    tone: "ok",
    title: en
      ? `Translation is healthy · served by ${servingName}`
      : `翻译正常 · 由 ${servingName} 承接`,
    action: "open-translate",
    actionLabel: en ? "Open translate" : "打开翻译",
  };
}
