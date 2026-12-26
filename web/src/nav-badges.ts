// 导航徽章严重度与输入框焦点判定（纯函数，无 DOM 运行时依赖）。
import type { RouteHealth } from "./llm-types";

export type NavBadgeTone = "fault" | "attention";

export interface NavBadgeInfo {
  count: number;
  tone: NavBadgeTone;
}

export interface NavBadgesResult {
  channels?: NavBadgeInfo;
  glossary?: NavBadgeInfo;
  tasks?: number;
  "local-models"?: number;
  pending?: NavBadgeInfo;
}

/**
 * 侧栏徽章按严重度着色：
 * - 渠道：有 failed（需要用户动手）标 fault 红；仅 cooldown/half_open（会自愈）标 attention 橙；否则不标。
 * - 词库与术语：有待确认术语标 attention 橙；无字段或 0 不标。
 * - 待审批配对：不挂在 connection 上，挂在底部待审批入口标 fault 红。
 * - 任务与本地模型：中性计数。
 */
export function computeNavBadges(input: {
  routeHealth?: Record<string, Pick<RouteHealth, "state">>;
  pendingPairings?: readonly { status: string }[];
  pendingGlossary?: number;
  runningOps: number;
  runningDeployments: number;
}): NavBadgesResult {
  const healthList = Object.values(input.routeHealth || {});
  const failedCount = healthList.filter((h) => h.state === "failed").length;
  const recoveringCount = healthList.filter(
    (h) => h.state === "cooldown" || h.state === "half_open",
  ).length;
  const pendingCount = (input.pendingPairings || []).filter((p) => p.status === "pending").length;
  const pendingGlossary =
    typeof input.pendingGlossary === "number" && Number.isFinite(input.pendingGlossary) && input.pendingGlossary > 0
      ? Math.floor(input.pendingGlossary)
      : 0;

  return {
    channels:
      failedCount > 0
        ? { count: failedCount, tone: "fault" }
        : recoveringCount > 0
          ? { count: recoveringCount, tone: "attention" }
          : undefined,
    glossary: pendingGlossary > 0 ? { count: pendingGlossary, tone: "attention" } : undefined,
    "local-models": input.runningDeployments > 0 ? input.runningDeployments : undefined,
    tasks: input.runningOps > 0 ? input.runningOps : undefined,
    pending: pendingCount > 0 ? { count: pendingCount, tone: "fault" } : undefined,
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
