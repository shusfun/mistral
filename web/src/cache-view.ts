// 缓存页纯逻辑：按 (route_id, model) 聚合多个术语变体 scope 并构造清理参数。
import { LOCAL_ROUTE_ID, type CacheClearTarget, type CacheScopeStat, type ChannelView } from "./llm-types";

export interface AggregatedCacheRow extends CacheScopeStat {
  key: string;
  scopes: string[];
  scopeCount: number;
  routeName: string;
  routeKnown: boolean;
}

/**
 * 将 stats.scopes 中 entries > 0 的记录按 `(route_id || scope, model || "")` 聚合。
 * 同一渠道+模型的 `-tv2`/`-tv3`/`-tv3-g<hash>` 变体合并为一行展示。
 */
export function aggregateCacheScopes(
  scopes: readonly CacheScopeStat[] | null | undefined,
  channels: readonly ChannelView[] | null | undefined,
  en: boolean,
): AggregatedCacheRow[] {
  if (!scopes?.length) return [];
  const byId = new Map((channels || []).map((c) => [c.id, c]));
  const groups = new Map<string, AggregatedCacheRow>();

  for (const s of scopes) {
    if (!s || !(s.entries > 0)) continue;
    const routeKey = s.route_id || s.scope;
    const modelKey = s.model || "";
    const key = `${routeKey}\0${modelKey}`;
    const existing = groups.get(key);
    if (existing) {
      existing.entries += s.entries;
      existing.bytes += s.bytes;
      existing.hits += s.hits;
      existing.misses += s.misses;
      if (!existing.scopes.includes(s.scope)) {
        existing.scopes.push(s.scope);
        existing.scopeCount = existing.scopes.length;
      }
      continue;
    }

    let routeName: string;
    let routeKnown: boolean;
    if (s.route_id === LOCAL_ROUTE_ID) {
      routeName = en ? "Local model" : "本地模型";
      routeKnown = true;
    } else if (s.route_id) {
      const ch = byId.get(s.route_id);
      if (ch) {
        routeName = ch.label;
        routeKnown = true;
      } else {
        routeName = en ? "Deleted channel" : "已删除的渠道";
        routeKnown = false;
      }
    } else {
      routeName = s.scope.split(":")[1] || s.scope;
      routeKnown = false;
    }

    groups.set(key, {
      key,
      scope: s.scope,
      route_id: s.route_id,
      model: s.model,
      entries: s.entries,
      bytes: s.bytes,
      hits: s.hits,
      misses: s.misses,
      scopes: [s.scope],
      scopeCount: 1,
      routeName,
      routeKnown,
    });
  }

  return [...groups.values()].sort((a, b) => b.bytes - a.bytes || b.entries - a.entries);
}

/** 根据聚合行生成清理请求体：有 route_id 时始终按路由+模型一次清完（兼容后端已合并的基 scope）。 */
export function buildCacheClearTarget(
  row: Pick<AggregatedCacheRow, "route_id" | "model" | "scope" | "scopes">,
): CacheClearTarget {
  if (row.route_id && row.route_id.trim()) {
    return row.model ? { route_id: row.route_id, model: row.model } : { route_id: row.route_id };
  }
  return { scope: row.scope };
}
