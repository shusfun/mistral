// Pure state-machine policies for in-page streaming translation (E-12 / v0.2.12).

import { normalizeLang, normalizeSource } from "../types";

export const MODEL_WINDOW = 32;
export const MODEL_REFILL = 16;
export const VIEWPORT_FAST_LANE_SLOTS = 6;
export const MAX_DISCONNECT_RETRIES = 3;
export const MAX_LOOKUP_TRANSIENT_RETRIES = 2;
export const MAX_DIRTY_ROOTS = 500;
export const DIRTY_DISPATCH_DEBOUNCE_MS = 80;

export const FATAL_PAGE_ERRORS = new Set([
  "MANAGER_OFFLINE",
  "MANAGER_UPDATING",
  "MANAGER_UNPAIRED",
  "EXTENSION_RELOADED",
  "origin_rejected",
  "KEY_REQUIRED",
  "cloud_key_required",
  "cloud_auth_rejected",
  "DEEPL_KEY_REQUIRED",
  "deepl_key_required",
  "deepl_auth_rejected",
  "LOCAL_MODEL_NOT_INSTALLED",
  "model_not_installed",
  "install_engine_and_model_first",
  "LOCAL_RUNTIME_STOPPED",
  "runtime_stopped",
  "LOCAL_RUNTIME_COOLDOWN",
  "runtime_cooldown",
  "local_route_disabled",
  "no_available_route",
  "channel_not_found",
]);

export function isFatalPageError(code: string): boolean {
  return FATAL_PAGE_ERRORS.has(code);
}

export function isWakingStage(ev: unknown): boolean {
  if (!ev || typeof ev !== "object") return false;
  const e = ev as { type?: unknown; stage?: unknown; state?: unknown };
  return (
    e.type === "stage" &&
    (e.stage === "berth_waking" || e.state === "waking")
  );
}

export function disconnectBackoffMs(attempt: number): number {
  const safeAttempt = Math.max(1, Math.min(MAX_DISCONNECT_RETRIES, attempt));
  return 350 * 2 ** (safeAttempt - 1);
}

export function shouldRetryDisconnect(previousAttempts: number): boolean {
  return previousAttempts < MAX_DISCONNECT_RETRIES;
}

export function remainingRetryDelayMs(
  nowMs: number,
  retryNotBeforeMs: number,
): number {
  return Math.max(0, retryNotBeforeMs - nowMs);
}

export function classifyRuntimeContextError(
  err: unknown,
  hasRuntimeId: boolean,
  expectedReload = false,
): "EXTENSION_RELOADED" | "EXTENSION_DISCONNECTED" | null {
  const msg = err instanceof Error ? err.message : String(err || "");
  if (/Extension context invalidated/i.test(msg)) {
    return "EXTENSION_RELOADED";
  }
  if (!hasRuntimeId || expectedReload) {
    return "EXTENSION_RELOADED";
  }
  if (/Receiving end does not exist|message port closed/i.test(msg)) {
    return "EXTENSION_DISCONNECTED";
  }
  return null;
}

export function buildPageMemoryKey(params: {
  sourceLang?: string | null;
  targetLang?: string | null;
  routeKey?: string | null;
  source: string;
}): string {
  const srcLang = normalizeLang(params.sourceLang || "auto");
  const tgtLang = normalizeLang(params.targetLang || "zh-CN");
  const routeKey = String(params.routeKey || "").trim();
  return `${srcLang}\x00${tgtLang}\x00${routeKey}\x00${normalizeSource(params.source)}`;
}

export function addBoundedDirtyRoot<T>(
  set: Set<T>,
  node: T,
  maxSize = MAX_DIRTY_ROOTS,
): boolean {
  if (set.has(node)) return true;
  if (set.size >= maxSize) return false;
  set.add(node);
  return true;
}

// Skip any root whose ancestor is already scheduled in the same drain batch.
export function dedupeAncestorRoots<
  T extends { contains(other: T): boolean },
>(roots: Iterable<T>): T[] {
  const unique = Array.from(new Set(roots));
  if (unique.length <= 1) return unique;
  const result: T[] = [];
  for (let i = 0; i < unique.length; i++) {
    const candidate = unique[i];
    let covered = false;
    for (let j = 0; j < unique.length; j++) {
      if (i === j) continue;
      const other = unique[j];
      if (other.contains(candidate)) {
        covered = true;
        break;
      }
    }
    if (!covered) result.push(candidate);
  }
  return result;
}

export function pickModelWindow<U>(options: {
  queue: Iterable<U>;
  queuedCount: number;
  getPriority: (u: U) => number;
  isConnected: (u: U) => boolean;
  windowSize?: number;
  refillAt?: number;
  fastLaneSlots?: number;
  maxBatch?: number;
}): { picked: { u: U; p: number }[]; disconnected: U[] } {
  const windowSize = options.windowSize ?? MODEL_WINDOW;
  const refillAt = options.refillAt ?? MODEL_REFILL;
  const fastLaneSlots = Math.max(
    0,
    options.fastLaneSlots ?? VIEWPORT_FAST_LANE_SLOTS,
  );
  const maxBatch = Math.min(options.maxBatch ?? 256, windowSize);
  const disconnected: U[] = [];
  const visible: { u: U; p: number }[] = [];
  const rest: { u: U; p: number }[] = [];

  for (const u of options.queue) {
    if (!options.isConnected(u)) {
      disconnected.push(u);
      continue;
    }
    const p = options.getPriority(u);
    if (p === 0) visible.push({ u, p });
    else rest.push({ u, p });
  }

  // When the standard window is full, reserve fast-lane slots solely for newly visible p=0 items.
  if (options.queuedCount >= windowSize) {
    const fastLaneRoom = Math.max(
      0,
      Math.min(maxBatch, windowSize + fastLaneSlots - options.queuedCount),
    );
    if (fastLaneRoom <= 0 || visible.length === 0) {
      return { picked: [], disconnected };
    }
    return { picked: visible.slice(0, fastLaneRoom), disconnected };
  }

  const available = Math.max(
    0,
    Math.min(maxBatch, windowSize - options.queuedCount),
  );
  const picked = visible.slice(0, available);
  if (options.queuedCount + picked.length <= refillAt) {
    rest.sort((a, b) => a.p - b.p);
    const room = Math.max(0, available - picked.length);
    picked.push(...rest.slice(0, room));
  }
  return { picked, disconnected };
}
