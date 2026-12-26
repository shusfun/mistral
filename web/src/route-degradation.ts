// 路由降级判定的唯一入口：总览 hero 与翻译页故障条共用。
// 后端在主渠道冷却 / 试探恢复期间仍把 primary_route 指向配置的第一渠道，
// 所以「谁在承接」只能按 route_order 与各路由健康状态推断，不能读 primary_route.label。
import { LOCAL_ROUTE_ID, type ChannelView, type RouteHealth } from "./llm-types";

export type RouteProblem = "cooldown" | "half_open" | "failed" | "no_key";

export interface RouteDegradation {
  /** 按顺序第一个已启用的路由（配置上的主渠道）；没有任何已启用路由时为 null。 */
  primary: { id: string; label: string } | null;
  /** 主渠道出了什么问题；主渠道健康时为 null。 */
  problem: RouteProblem | null;
  /** 主渠道的冷却截止时间（RFC3339），仅 cooldown 时有。 */
  retryAt?: string;
  /** 正在承接的路由：按顺序第一个健康的路由；一个都没有时为 null。 */
  serving: { id: string; label: string } | null;
}

function routeProblem(health: RouteHealth | undefined, ch?: ChannelView): RouteProblem | null {
  if (ch && ch.kind !== "deepl" && !ch.has_key) return "no_key";
  switch (health?.state) {
    case "cooldown":
      return "cooldown";
    case "half_open":
      return "half_open";
    case "failed":
      return "failed";
    default:
      return null;
  }
}

export function resolveRouteDegradation(input: {
  routeOrder: readonly string[];
  channels: readonly ChannelView[];
  health: Record<string, RouteHealth | undefined>;
  localLabel: string;
}): RouteDegradation {
  const byId = new Map(input.channels.map((c) => [c.id, c]));
  const enabled: { id: string; label: string; ch?: ChannelView }[] = [];
  for (const id of input.routeOrder) {
    if (id === LOCAL_ROUTE_ID) {
      if (input.health[id]?.state !== "disabled") enabled.push({ id, label: input.localLabel });
      continue;
    }
    const ch = byId.get(id);
    if (ch?.enabled) enabled.push({ id, label: ch.label || id, ch });
  }
  const first = enabled[0];
  if (!first) return { primary: null, problem: null, serving: null };
  const problem = routeProblem(input.health[first.id], first.ch);
  const servingEntry = enabled.find((r) => {
    const st = input.health[r.id]?.state;
    return routeProblem(input.health[r.id], r.ch) === null && (st === "ok" || st === undefined);
  });
  return {
    primary: { id: first.id, label: first.label },
    problem,
    retryAt: problem === "cooldown" ? input.health[first.id]?.until : undefined,
    serving: servingEntry ? { id: servingEntry.id, label: servingEntry.label } : null,
  };
}
