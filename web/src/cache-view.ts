// 缓存页纯逻辑：按 (route_id, model) 聚合多个术语变体 scope 并构造清理参数。
import { LOCAL_ROUTE_ID, type CacheClearTarget, type CacheScopeStat, type ChannelView } from "./llm-types";

export interface AggregatedCacheRow extends CacheScopeStat {
  key: string;
  scopes: string[];
  scopeCount: number;
  routeName: string;
  routeKnown: boolean;
  modelLabel: string;
}

const HEX_HASH_SEG_RE = /^[0-9a-f]{16,}$/i;
const POLICY_PREFIX_RE = /^qingyi-paragraph-v\d+-/i;
const POLICY_SUFFIX_RE = /-tv\d+(?:-g[0-9a-f]+)?$/i;

function isHexHashValue(value: string): boolean {
  const parts = value
    .trim()
    .split(":")
    .filter((p) => p.length > 0);
  return parts.length > 0 && parts.every((p) => HEX_HASH_SEG_RE.test(p));
}

function extractLocalPolicyLabel(scope: string): string {
  const trimmed = (scope || "").trim();
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon < 0) return "";
  const rawTail = trimmed.slice(lastColon + 1).trim();
  if (!rawTail || isHexHashValue(rawTail)) return "";
  const withoutSuffix = rawTail.replace(POLICY_SUFFIX_RE, "");
  if (!POLICY_PREFIX_RE.test(withoutSuffix)) return "";
  const label = withoutSuffix.replace(POLICY_PREFIX_RE, "").trim();
  return label && !isHexHashValue(label) ? label : "";
}

/** 构造缓存页可读模型名；保留原始 model 供清理请求精确匹配。 */
export function formatCacheModelDisplay(
  scope: Pick<CacheScopeStat, "route_id" | "model" | "model_label" | "scope">,
  en: boolean,
): string {
  const explicit = (scope.model_label || "").trim();
  if (explicit && !isHexHashValue(explicit)) {
    return explicit;
  }
  const rawModel = (scope.model || "").trim();
  if (scope.route_id === LOCAL_ROUTE_ID && rawModel && isHexHashValue(rawModel)) {
    const derived = extractLocalPolicyLabel(scope.scope);
    if (derived) return derived;
    return en ? "Built-in local model" : "内置本地模型";
  }
  return scope.model || (scope.route_id ? "—" : scope.scope);
}

function pickLatestTimestamp(
  prev: string | undefined,
  next: string | undefined,
): string | undefined {
  const p = (prev || "").trim();
  const n = (next || "").trim();
  if (!n) return p || undefined;
  if (!p) return n;
  const pMs = Date.parse(p);
  const nMs = Date.parse(n);
  if (!Number.isFinite(nMs)) return p;
  if (!Number.isFinite(pMs)) return n;
  return nMs > pMs ? n : p;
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
      existing.last_written_at = pickLatestTimestamp(existing.last_written_at, s.last_written_at);
      if (!existing.scopes.includes(s.scope)) {
        existing.scopes.push(s.scope);
        existing.scopeCount = existing.scopes.length;
      }
      const nextExplicit = (s.model_label || "").trim();
      const existingExplicit = (existing.model_label || "").trim();
      if (
        nextExplicit &&
        !isHexHashValue(nextExplicit) &&
        (!existingExplicit || isHexHashValue(existingExplicit))
      ) {
        existing.model_label = s.model_label;
        existing.modelLabel = formatCacheModelDisplay(s, en);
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
      model_label: s.model_label,
      entries: s.entries,
      bytes: s.bytes,
      hits: s.hits,
      misses: s.misses,
      last_written_at: s.last_written_at?.trim() || undefined,
      scopes: [s.scope],
      scopeCount: 1,
      routeName,
      routeKnown,
      modelLabel: formatCacheModelDisplay(s, en),
    });
  }

  return [...groups.values()].sort((a, b) => b.bytes - a.bytes || b.entries - a.entries);
}

export const CACHE_BUDGET_MIN_MIB = 32;
export const CACHE_BUDGET_MAX_MIB = 16384;

/** 校验缓存上限输入（MiB）：仅允许 32–16384 之间的有限数值。 */
export function validateCacheBudgetMiB(
  raw: number,
): { valid: boolean; mib: number; error: "invalid" | "range" | null } {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { valid: false, mib: 0, error: "invalid" };
  }
  const floored = Math.floor(raw);
  if (floored < CACHE_BUDGET_MIN_MIB || floored > CACHE_BUDGET_MAX_MIB) {
    return { valid: false, mib: floored, error: "range" };
  }
  return { valid: true, mib: floored, error: null };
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
