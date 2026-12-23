// Unified manager request gateway: concurrency slots, auth clearing, updating probe,
// and bounded pairing cancellation tracking (E-06, E-08).

export interface StreamGate {
  acquire(foreground: boolean, signal: AbortSignal): Promise<void>;
  release(): void;
  readonly activeCount: number;
  readonly waiterCount: number;
}

export function createStreamGate(maxStreams = 4): StreamGate {
  let open = 0;
  const waiters: { foreground: boolean; grant: () => void }[] = [];

  return {
    get activeCount() {
      return open;
    },
    get waiterCount() {
      return waiters.length;
    },
    acquire(foreground: boolean, signal: AbortSignal): Promise<void> {
      if (signal.aborted) return Promise.reject(new Error("CANCELLED"));
      if (open < maxStreams) {
        open++;
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          const i = waiters.indexOf(waiter);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error("CANCELLED"));
        };
        const waiter = {
          foreground,
          grant: () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          },
        };
        signal.addEventListener("abort", onAbort, { once: true });
        const firstBackground = foreground
          ? waiters.findIndex((w) => !w.foreground)
          : -1;
        if (firstBackground >= 0) {
          waiters.splice(firstBackground, 0, waiter);
        } else {
          waiters.push(waiter);
        }
      });
    },
    release() {
      const next = waiters.shift();
      if (next) next.grant();
      else open = Math.max(0, open - 1);
    },
  };
}

export interface ManagerCallOptions<T> {
  gate: StreamGate;
  stream?: { foreground: boolean; signal: AbortSignal };
  onStreamStart?: () => void;
  onStreamEnd?: () => void;
  onUnpaired: () => Promise<void>;
  probeUpdating: () => Promise<boolean>;
  execute: () => Promise<T>;
}

export async function executeManagerCall<T>(
  opts: ManagerCallOptions<T>,
): Promise<T> {
  let slotAcquired = false;
  if (opts.stream) {
    opts.onStreamStart?.();
    try {
      await opts.gate.acquire(opts.stream.foreground, opts.stream.signal);
      slotAcquired = true;
    } catch (err) {
      opts.onStreamEnd?.();
      throw err;
    }
  }
  try {
    return await opts.execute();
  } catch (err) {
    const code = err instanceof Error ? err.message : "MANAGER_OFFLINE";
    if (code === "MANAGER_UNPAIRED") {
      try {
        await opts.onUnpaired();
      } catch {
        // preserve original error
      }
      throw err;
    }
    if (code === "MANAGER_OFFLINE") {
      const updating = await opts.probeUpdating().catch(() => false);
      if (updating) {
        throw new Error("MANAGER_UPDATING");
      }
    }
    throw err;
  } finally {
    if (slotAcquired) opts.gate.release();
    if (opts.stream) opts.onStreamEnd?.();
  }
}

// Bounded set of cancelled pairing requestIds so late approved polls are dropped (E-06).
export function createPairingCancelTracker(maxEntries = 32) {
  const cancelled = new Set<string>();
  return {
    cancel(requestId: string) {
      const id = requestId.trim();
      if (!id) return;
      if (cancelled.has(id)) cancelled.delete(id);
      cancelled.add(id);
      while (cancelled.size > maxEntries) {
        const oldest = cancelled.values().next().value;
        if (oldest !== undefined) cancelled.delete(oldest);
      }
    },
    isCancelled(requestId: string): boolean {
      return cancelled.has(requestId.trim());
    },
    clear(requestId: string) {
      cancelled.delete(requestId.trim());
    },
  };
}
