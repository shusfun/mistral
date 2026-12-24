// 导航徽章严重度与输入框焦点判定（纯函数，无 DOM 运行时依赖）。
import type { RouteHealth } from "./llm-types";

export type NavBadgeTone = "error" | "warn";

export interface NavBadgeInfo {
  count: number;
  tone: NavBadgeTone;
}

export interface NavBadgesResult {
  channels?: NavBadgeInfo;
  connection?: NavBadgeInfo;
  instances?: number;
  activity?: number;
}

/**
 * 侧栏徽章按严重度着色：
 * - 渠道：有 failed（需要用户动手）标红；仅 cooldown/half_open（会自愈）标黄；否则不标。
 * - 客户端与 API：有待审批配对（需要用户处理）标红；否则不标。
 */
export function computeNavBadges(input: {
  routeHealth?: Record<string, Pick<RouteHealth, "state">>;
  pendingPairings?: readonly { status: string }[];
  runningOps: number;
  runningDeployments: number;
}): NavBadgesResult {
  const healthList = Object.values(input.routeHealth || {});
  const failedCount = healthList.filter((h) => h.state === "failed").length;
  const recoveringCount = healthList.filter(
    (h) => h.state === "cooldown" || h.state === "half_open",
  ).length;
  const pendingCount = (input.pendingPairings || []).filter((p) => p.status === "pending").length;

  return {
    channels:
      failedCount > 0
        ? { count: failedCount, tone: "error" }
        : recoveringCount > 0
          ? { count: recoveringCount, tone: "warn" }
          : undefined,
    connection: pendingCount > 0 ? { count: pendingCount, tone: "error" } : undefined,
    instances: input.runningDeployments > 0 ? input.runningDeployments : undefined,
    activity: input.runningOps > 0 ? input.runningOps : undefined,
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
