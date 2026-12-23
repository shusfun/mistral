// Pure state-machine policies for in-page streaming translation (E-12).

export const MODEL_WINDOW = 32;
export const MODEL_REFILL = 16;
export const MAX_DISCONNECT_RETRIES = 3;
export const MAX_DIRTY_ROOTS = 500;

export function disconnectBackoffMs(attempt: number): number {
  const safeAttempt = Math.max(1, Math.min(MAX_DISCONNECT_RETRIES, attempt));
  return 350 * 2 ** (safeAttempt - 1);
}

export function shouldRetryDisconnect(previousAttempts: number): boolean {
  return previousAttempts < MAX_DISCONNECT_RETRIES;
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

export function pickModelWindow<U>(options: {
  queue: Iterable<U>;
  queuedCount: number;
  getPriority: (u: U) => number;
  isConnected: (u: U) => boolean;
  windowSize?: number;
  refillAt?: number;
  maxBatch?: number;
}): { picked: { u: U; p: number }[]; disconnected: U[] } {
  const windowSize = options.windowSize ?? MODEL_WINDOW;
  const refillAt = options.refillAt ?? MODEL_REFILL;
  const maxBatch = Math.min(options.maxBatch ?? 256, windowSize);
  const available = Math.max(0, Math.min(maxBatch, windowSize - options.queuedCount));
  const disconnected: U[] = [];
  if (available <= 0) {
    // Still prune disconnected items so queue stays bounded.
    for (const u of options.queue) {
      if (!options.isConnected(u)) disconnected.push(u);
    }
    return { picked: [], disconnected };
  }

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

  // Viewport segments are capped by the remaining window size too (E-12).
  const picked = visible.slice(0, available);
  if (options.queuedCount + picked.length <= refillAt) {
    rest.sort((a, b) => a.p - b.p);
    const room = Math.max(0, available - picked.length);
    picked.push(...rest.slice(0, room));
  }
  return { picked, disconnected };
}
