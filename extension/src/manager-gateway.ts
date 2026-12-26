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

export const RELOAD_IDLE_QUIET_MS = 15_000;
export const CAPABILITIES_TTL_MS = 60_000;
export const CAPABILITIES_FAIL_BACKOFF_MS = 5_000;

export interface CapabilitiesCacheOptions<L> {
  fetcher: (
    localUrl: string,
    token: string,
  ) => Promise<{
    limits: L;
    ok?: boolean;
    status?: number;
    errorCode?: string;
  }>;
  defaultLimits: () => L;
  onFailure?: (info: { status?: number; errorCode?: string }) => void;
  ttlMs?: number;
  failBackoffMs?: number;
  now?: () => number;
}

// Singleflight capabilities cache with short failure backoff so fallback defaults are never cached as 60s successes.
export function createCapabilitiesCache<L>(opts: CapabilitiesCacheOptions<L>) {
  const ttlMs = opts.ttlMs ?? CAPABILITIES_TTL_MS;
  const failBackoffMs = opts.failBackoffMs ?? CAPABILITIES_FAIL_BACKOFF_MS;
  const now = opts.now ?? Date.now;

  let cachedKey = "";
  let cachedLimits: L = opts.defaultLimits();
  let cachedAt = 0;
  let retryAfter = 0;
  let inFlight: { key: string; promise: Promise<L> } | null = null;

  return {
    invalidate() {
      cachedKey = "";
      cachedLimits = opts.defaultLimits();
      cachedAt = 0;
      retryAfter = 0;
      inFlight = null;
    },
    async get(localUrl: string, token: string, forceRefresh = false): Promise<L> {
      if (!token) return opts.defaultLimits();
      const key = `${localUrl}\x00${token}`;
      const ts = now();

      if (!forceRefresh && cachedKey === key) {
        if (cachedAt > 0 && ts - cachedAt < ttlMs) {
          return cachedLimits;
        }
        if (retryAfter > 0 && ts < retryAfter) {
          return cachedLimits;
        }
      }

      // Singleflight concurrent calls for the same endpoint+token.
      if (inFlight && inFlight.key === key && !forceRefresh) {
        return inFlight.promise;
      }

      const flight: { key: string; promise: Promise<L> } = {
        key,
        promise: Promise.resolve(opts.defaultLimits()),
      };
      flight.promise = (async () => {
        try {
          const res = await opts.fetcher(localUrl, token);
          if (res.ok === false) {
            opts.onFailure?.({ status: res.status, errorCode: res.errorCode });
            cachedKey = key;
            cachedLimits = opts.defaultLimits();
            cachedAt = 0;
            retryAfter = now() + failBackoffMs;
            return cachedLimits;
          }
          cachedKey = key;
          cachedLimits = res.limits;
          cachedAt = now();
          retryAfter = 0;
          return cachedLimits;
        } catch {
          cachedKey = key;
          cachedLimits = opts.defaultLimits();
          cachedAt = 0;
          retryAfter = now() + failBackoffMs;
          return cachedLimits;
        } finally {
          if (inFlight === flight) inFlight = null;
        }
      })();

      inFlight = flight;
      return flight.promise;
    },
  };
}

export interface ReloadGuardOptions {
  idleQuietMs?: number;
  now?: () => number;
  onBeforeReload?: (activeTabs: number[]) => void | Promise<void>;
  onReload: () => void;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

// Guard chrome.runtime.reload() behind zero in-flight requests, zero active translating tabs, and an idle quiet window.
export function createReloadGuard(opts: ReloadGuardOptions) {
  const idleQuietMs = opts.idleQuietMs ?? RELOAD_IDLE_QUIET_MS;
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? setTimeout;
  const clearTimer = opts.clearTimer ?? clearTimeout;

  let inFlightRequests = 0;
  let lastActivityAt = now();
  let reloadPending = false;
  let reloading = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tabRefCounts = new Map<number, number>();
  const knownTranslatingTabs = new Set<number>();

  const clearScheduled = () => {
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
  };

  const triggerReload = () => {
    if (reloading) return;
    reloading = true;
    reloadPending = false;
    clearScheduled();
    const tabsToNotify = Array.from(
      new Set([...tabRefCounts.keys(), ...knownTranslatingTabs]),
    );
    void Promise.resolve(opts.onBeforeReload?.(tabsToNotify))
      .catch(() => {})
      .finally(() => {
        opts.onReload();
      });
  };

  const evaluate = () => {
    clearScheduled();
    if (!reloadPending || reloading) return;
    if (inFlightRequests > 0 || tabRefCounts.size > 0) return;
    const elapsed = now() - lastActivityAt;
    const remaining = idleQuietMs - elapsed;
    if (remaining <= 0) {
      triggerReload();
      return;
    }
    timer = setTimer(() => {
      timer = undefined;
      evaluate();
    }, remaining);
  };

  return {
    beginRequest(tabId?: number) {
      inFlightRequests++;
      lastActivityAt = now();
      if (tabId !== undefined && tabId > 0) {
        knownTranslatingTabs.add(tabId);
        tabRefCounts.set(tabId, (tabRefCounts.get(tabId) || 0) + 1);
      }
      clearScheduled();
    },
    endRequest(tabId?: number) {
      inFlightRequests = Math.max(0, inFlightRequests - 1);
      lastActivityAt = now();
      if (tabId !== undefined && tabId > 0) {
        const next = (tabRefCounts.get(tabId) || 0) - 1;
        if (next <= 0) tabRefCounts.delete(tabId);
        else tabRefCounts.set(tabId, next);
      }
      evaluate();
    },
    removeTab(tabId: number) {
      knownTranslatingTabs.delete(tabId);
      tabRefCounts.delete(tabId);
      evaluate();
    },
    requestReload() {
      if (reloading) return;
      reloadPending = true;
      evaluate();
    },
    dispose() {
      clearScheduled();
    },
    snapshot() {
      return {
        inFlightRequests,
        activeTabCount: tabRefCounts.size,
        lastActivityAt,
        reloadPending,
        reloading,
      };
    },
  };
}

export interface TabEventForwarderOptions<E> {
  sendToTab: (event: E) => Promise<void>;
  onAbortUpstream: () => void;
  maxConsecutiveFailures?: number;
}

// Serialized per-tab event sender that aborts the upstream stream when a tab disappears or fails repeatedly.
export function createTabEventForwarder<E>(opts: TabEventForwarderOptions<E>) {
  const maxFailures = opts.maxConsecutiveFailures ?? 2;
  let consecutiveFailures = 0;
  let aborted = false;
  let tail = Promise.resolve();

  const handleFailure = (err: unknown) => {
    consecutiveFailures++;
    const msg = err instanceof Error ? err.message : String(err || "");
    const fatalTabError =
      /No tab with id|Receiving end does not exist|Tab closed/i.test(msg);
    if (!aborted && (fatalTabError || consecutiveFailures >= maxFailures)) {
      aborted = true;
      opts.onAbortUpstream();
    }
  };

  return {
    send(event: E): Promise<void> {
      if (aborted) return Promise.resolve();
      const next = tail.then(async () => {
        if (aborted) return;
        try {
          await opts.sendToTab(event);
          consecutiveFailures = 0;
        } catch (err) {
          handleFailure(err);
        }
      });
      tail = next;
      return next;
    },
    flush(): Promise<void> {
      return tail;
    },
    isAborted: () => aborted,
    failureCount: () => consecutiveFailures,
  };
}

export interface StreamBatchTarget {
  batchStreamId: string;
  updates: { index: number; priority: number }[];
}

// Tracks logical streamIds and their split backend batch streamIds per tab so REPRIORITIZE broadcasts accurately.
export function createTabStreamRegistry() {
  const tabStreams = new Map<number, Set<string>>();
  const logicalBatches = new Map<
    string,
    {
      tabId: number;
      batchStreamId: string;
      indexMap: Map<number, number>;
    }[]
  >();

  return {
    register(
      tabId: number,
      logicalStreamId: string,
      batchStreamId: string,
      origToLocalIndex: Map<number, number>,
    ) {
      if (tabId > 0) {
        let set = tabStreams.get(tabId);
        if (!set) {
          set = new Set();
          tabStreams.set(tabId, set);
        }
        set.add(logicalStreamId);
      }
      const list = logicalBatches.get(logicalStreamId) || [];
      list.push({ tabId, batchStreamId, indexMap: origToLocalIndex });
      logicalBatches.set(logicalStreamId, list);
    },
    unregister(tabId: number, logicalStreamId: string) {
      logicalBatches.delete(logicalStreamId);
      const set = tabStreams.get(tabId);
      if (set) {
        set.delete(logicalStreamId);
        if (set.size === 0) tabStreams.delete(tabId);
      }
    },
    removeTab(tabId: number) {
      const set = tabStreams.get(tabId);
      if (!set) return;
      for (const sid of set) {
        logicalBatches.delete(sid);
      }
      tabStreams.delete(tabId);
    },
    resolveTargets(
      tabId: number,
      logicalStreamId: string,
      updates: { index: number; priority: number }[],
    ): StreamBatchTarget[] {
      const batches = logicalBatches.get(logicalStreamId);
      if (!batches || batches.length === 0) {
        return [{ batchStreamId: logicalStreamId, updates }];
      }
      const targets: StreamBatchTarget[] = [];
      for (const entry of batches) {
        if (tabId > 0 && entry.tabId !== tabId) continue;
        const mapped: { index: number; priority: number }[] = [];
        for (const u of updates) {
          const localIdx = entry.indexMap.get(u.index);
          if (localIdx !== undefined) {
            mapped.push({ index: localIdx, priority: u.priority });
          }
        }
        if (mapped.length > 0) {
          targets.push({ batchStreamId: entry.batchStreamId, updates: mapped });
        }
      }
      return targets.length > 0
        ? targets
        : [{ batchStreamId: logicalStreamId, updates }];
    },
    getTabStreamIds(tabId: number): string[] {
      const set = tabStreams.get(tabId);
      return set ? Array.from(set) : [];
    },
  };
}

// Tracks active tab per window and awaits initial query completion to prevent cold-start races.
export function createActiveTabTracker(
  queryActiveTabs: () => Promise<{ windowId?: number; id?: number }[]>,
) {
  const windowActiveTab = new Map<number, number>();
  let initialized = false;
  let initPromise: Promise<void> | null = null;

  const refresh = async (): Promise<void> => {
    try {
      const tabs = await queryActiveTabs();
      windowActiveTab.clear();
      for (const tab of tabs) {
        if (tab.windowId !== undefined && tab.id !== undefined) {
          windowActiveTab.set(tab.windowId, tab.id);
        }
      }
    } catch {
      // ignore startup race
    } finally {
      initialized = true;
    }
  };

  initPromise = refresh();

  return {
    refresh: () => {
      initPromise = refresh();
      return initPromise;
    },
    setActive(windowId: number, tabId: number): number | undefined {
      const prev = windowActiveTab.get(windowId);
      windowActiveTab.set(windowId, tabId);
      return prev;
    },
    removeTab(tabId: number) {
      for (const [winId, activeId] of windowActiveTab) {
        if (activeId === tabId) windowActiveTab.delete(winId);
      }
    },
    async isTabActive(tabId: number): Promise<boolean> {
      if (!initialized && initPromise) {
        await initPromise;
      }
      if (!windowActiveTab.size) return true;
      for (const activeId of windowActiveTab.values()) {
        if (activeId === tabId) return true;
      }
      return false;
    },
  };
}
