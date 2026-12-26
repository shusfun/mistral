// 导航徽章严重度与输入框焦点判定（纯函数，无 DOM 运行时依赖）。
import { extractLatestInstallOp } from "./deployment-ops";
import type { ChannelView, RouteHealth } from "./llm-types";
import { LOCAL_ROUTE_ID } from "./llm-types";
import { resolveRouteDegradation, type RouteDegradation } from "./route-degradation";
import type { DeploymentView, OperationItem } from "./types";

export type NavBadgeTone = "fault" | "attention" | "info";

export interface NavBadgeInfo {
  count?: number;
  label?: string;
  tone: NavBadgeTone;
}

export interface NavBadgesResult {
  channels?: NavBadgeInfo;
  glossary?: NavBadgeInfo;
  tasks?: number;
  "local-models"?: NavBadgeInfo;
  pending?: NavBadgeInfo;
}

/**
 * 侧栏徽章按严重度着色：
 * - 渠道：无可用渠道（没有任何健康路由，或没有任何启用路由）标 fault "!"；
 *   有渠道 failed/cooldown/half_open 标 attention 色数字（非 ok 渠道数）；全正常不标。
 * - 词库与术语：有待确认术语标中性 info 计数；无字段或 0 不标。
 * - 本地模型：有失败实例或最近一次运行时安装操作失败（且之后无成功）标 fault "!"；
 *   否则有运行中部署标中性 info 计数。
 * - 待审批配对：不挂在 connection 上，挂在底部待审批入口标 attention（需操作，不是故障；红色只留给真实故障）。
 * - 任务：中性计数。
 */
export function computeNavBadges(input: {
  routeHealth?: Record<string, Pick<RouteHealth, "state">>;
  routeOrder?: readonly string[];
  channels?: readonly ChannelView[];
  degradation?: Pick<RouteDegradation, "primary" | "serving">;
  pendingPairings?: readonly { status: string }[];
  pendingGlossary?: number;
  deployments?: readonly Pick<DeploymentView, "status">[];
  operations?: readonly OperationItem[];
  runningOps: number;
  runningDeployments: number;
}): NavBadgesResult {
  const health = input.routeHealth || {};
  const hasRoutingInfo =
    input.degradation !== undefined ||
    input.routeOrder !== undefined ||
    input.channels !== undefined;

  let noAvailableChannel = false;
  let enabledIds: Set<string> | null = null;

  if (input.degradation !== undefined) {
    noAvailableChannel =
      input.degradation.primary === null || input.degradation.serving === null;
  } else if (input.routeOrder !== undefined || input.channels !== undefined) {
    const routeOrder = input.routeOrder || [];
    const channels = input.channels || [];
    const deg = resolveRouteDegradation({
      routeOrder,
      channels,
      health: health as Record<string, RouteHealth | undefined>,
      localLabel: "",
    });
    noAvailableChannel = deg.primary === null || deg.serving === null;

    const byId = new Map(channels.map((c) => [c.id, c]));
    enabledIds = new Set<string>();
    for (const id of routeOrder) {
      if (id === LOCAL_ROUTE_ID) {
        if (health[id]?.state !== "disabled") enabledIds.add(id);
      } else if (byId.get(id)?.enabled) {
        enabledIds.add(id);
      }
    }
  }

  const healthEntries = Object.entries(health);
  const nonOkCount = healthEntries.filter(([id, h]) => {
    if (enabledIds && !enabledIds.has(id)) return false;
    return h.state === "failed" || h.state === "cooldown" || h.state === "half_open";
  }).length;

  const pendingCount = (input.pendingPairings || []).filter((p) => p.status === "pending").length;
  const pendingGlossary =
    typeof input.pendingGlossary === "number" && Number.isFinite(input.pendingGlossary) && input.pendingGlossary > 0
      ? Math.floor(input.pendingGlossary)
      : 0;

  let channelsBadge: NavBadgeInfo | undefined;
  if (hasRoutingInfo && noAvailableChannel) {
    channelsBadge = { label: "!", tone: "fault" };
  } else if (nonOkCount > 0) {
    channelsBadge = { count: nonOkCount, tone: "attention" };
  }

  const hasFailedDeployment = (input.deployments || []).some(
    (d) => d.status?.state === "failed",
  );
  const latestEngineInstall = extractLatestInstallOp(input.operations, "engine");
  const hasFailedEngineInstall = latestEngineInstall?.state === "failed";
  const runningDeploymentCount =
    input.deployments !== undefined
      ? input.deployments.filter((d) => d.status?.state === "running").length
      : input.runningDeployments;

  let localModelsBadge: NavBadgeInfo | undefined;
  if (hasFailedDeployment || hasFailedEngineInstall) {
    localModelsBadge = { label: "!", tone: "fault" };
  } else if (runningDeploymentCount > 0) {
    localModelsBadge = { count: runningDeploymentCount, tone: "info" };
  }

  return {
    channels: channelsBadge,
    glossary: pendingGlossary > 0 ? { count: pendingGlossary, tone: "info" } : undefined,
    "local-models": localModelsBadge,
    tasks: input.runningOps > 0 ? input.runningOps : undefined,
    pending: pendingCount > 0 ? { count: pendingCount, tone: "attention" } : undefined,
  };
}

/** 判断聚焦元素是否是输入控件（用于暂缓全屏弹窗以免打断用户输入）。 */
export function isEditableElementFocused(
  el: { tagName?: string; isContentEditable?: boolean; getAttribute?: (name: string) => string | null } | null | undefined,
): boolean {
  if (!el) return false;
  const tag = (el.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  const role = el.getAttribute?.("role");
  if (role === "combobox" || role === "textbox" || role === "spinbutton") return true;
  return false;
}
