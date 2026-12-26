// 危险确认分级的纯规则（无 DOM / preact 依赖，便于 node 单测）。
export type DangerLevel = "single" | "bulk" | "global";

/** global 级必须输入与 confirmName 完全一致的文字；single/bulk 直接就绪。 */
export function dangerConfirmReady(
  level: DangerLevel,
  confirmName: string | undefined,
  typed: string,
): boolean {
  if (level !== "global") return true;
  if (typeof confirmName !== "string" || confirmName.length === 0) return false;
  return typed === confirmName;
}
