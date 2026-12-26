// 总览页 hero 一句话状态卡纯逻辑：三档状态（正常 / 降级 / 无可用渠道）。
// 零 DOM / Preact 运行时依赖，复用共享 resolveRouteDegradation 作为降级判定唯一入口。
import type { ChannelView, RouteHealth } from "../../llm-types";
import { resolveRouteDegradation, type RouteProblem } from "../../route-degradation";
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

function formatDegradedDetail(
  servingName: string,
  problem: RouteProblem,
  retryAt: string | undefined,
  probing: boolean | undefined,
  now: number,
  en: boolean,
): string {
  const cd = formatRetryCountdown(retryAt, now, en);
  if (cd) {
    return en
      ? `Switched to ${servingName}, retrying in ~${cd}`
      : `已自动改用 ${servingName}，约 ${cd}后重试`;
  }
  if (problem === "half_open") {
    return en
      ? probing
        ? `Switched to ${servingName}, trying recovery now`
        : `Switched to ${servingName}, waiting to try recovery`
      : probing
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
  const { routeOrder, channels, health, en } = input;
  const now = input.now ?? Date.now();
  const degradation = resolveRouteDegradation({
    routeOrder,
    channels,
    health,
    localLabel: en ? "Local model" : "本地模型",
  });

  if (!degradation.primary || !degradation.serving) {
    let detail: string | undefined;
    if (degradation.primary && degradation.problem === "cooldown") {
      const cd = formatRetryCountdown(degradation.retryAt, now, en);
      detail = cd
        ? en
          ? `${degradation.primary.label} is cooling down, retrying in ~${cd}; no backup channel is ready.`
          : `${degradation.primary.label} 正在冷却，约 ${cd}后重试；当前没有可接管的备用渠道。`
        : en
          ? `${degradation.primary.label} is cooling down; no backup channel is ready.`
          : `${degradation.primary.label} 正在冷却；当前没有可接管的备用渠道。`;
    } else if (degradation.primary && degradation.problem === "half_open") {
      const probing = health[degradation.primary.id]?.probing;
      detail = probing
        ? en
          ? `${degradation.primary.label} is trying to recover; no backup channel is ready.`
          : `${degradation.primary.label} 正在试探恢复；当前没有可接管的备用渠道。`
        : en
          ? `${degradation.primary.label} is waiting to try recovery; no backup channel is ready.`
          : `${degradation.primary.label} 等待试探恢复；当前没有可接管的备用渠道。`;
    }
    return {
      tone: "fault",
      title: en ? "No available translation channels" : "没有可用的翻译渠道",
      detail,
      action: "add-channel",
      actionLabel: en ? "Add channel" : "添加渠道",
    };
  }

  if (degradation.problem !== null) {
    return {
      tone: "attention",
      title: en
        ? `Translation works, but primary channel ${degradation.primary.label} failed to connect`
        : `翻译正常，但主渠道 ${degradation.primary.label} 连接失败`,
      detail: formatDegradedDetail(
        degradation.serving.label,
        degradation.problem,
        degradation.retryAt,
        health[degradation.primary.id]?.probing,
        now,
        en,
      ),
      action: "view-channels",
      actionLabel: en ? "View channels" : "查看渠道",
    };
  }

  return {
    tone: "ok",
    title: en
      ? `Translation is healthy · served by ${degradation.serving.label}`
      : `翻译正常 · 由 ${degradation.serving.label} 承接`,
    action: "open-translate",
    actionLabel: en ? "Open translate" : "打开翻译",
  };
}

export interface OverviewBannerItem {
  key: "recovered-from-backup" | "evicted-deployments";
  tone: "attention";
  reason: string;
}

/**
 * 总览页顶部横幅列表。
 * 本地引擎故障已下沉到渠道健康表本地行（含「查看日志」与「修复」），不再在顶部重复挂横幅。
 */
export function selectOverviewBanners(input: {
  recoveredFromBackup?: boolean;
  evictedDeployments?: readonly string[];
  en: boolean;
}): OverviewBannerItem[] {
  const items: OverviewBannerItem[] = [];
  if (input.recoveredFromBackup) {
    items.push({
      key: "recovered-from-backup",
      tone: "attention",
      reason: input.en
        ? "Settings were damaged and restored from backup."
        : "设置文件损坏，已自动从备份恢复。",
    });
  }
  if (input.evictedDeployments && input.evictedDeployments.length > 0) {
    items.push({
      key: "evicted-deployments",
      tone: "attention",
      reason: input.en
        ? `Idle deployments stopped to free memory: ${input.evictedDeployments.join(", ")}`
        : `为腾出内存，已停止空闲实例：${input.evictedDeployments.join("、")}`,
    });
  }
  return items;
}
