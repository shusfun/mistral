// 导航徽章与输入框焦点判定（纯函数，无 DOM 运行时依赖）。
import type { DeploymentView } from "./types";

export type NavBadgeTone = "fault" | "attention" | "info";

export interface NavBadgeInfo {
  count?: number;
  label?: string;
  tone: NavBadgeTone;
}

export interface NavBadgesResult {
  "local-models"?: NavBadgeInfo;
}

export function computeNavBadges(input: {
  deployments?: readonly Pick<DeploymentView, "status">[];
  runningDeployments: number;
}): NavBadgesResult {
  const hasFailedDeployment = (input.deployments || []).some(
    (d) => d.status?.state === "failed",
  );
  const runningDeploymentCount =
    input.deployments !== undefined
      ? input.deployments.filter((d) => d.status?.state === "running").length
      : input.runningDeployments;

  let localModelsBadge: NavBadgeInfo | undefined;
  if (hasFailedDeployment) {
    localModelsBadge = { label: "!", tone: "fault" };
  } else if (runningDeploymentCount > 0) {
    localModelsBadge = { count: runningDeploymentCount, tone: "info" };
  }

  return {
    "local-models": localModelsBadge,
  };
}

/** 判断聚焦元素是否是输入控件。 */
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
