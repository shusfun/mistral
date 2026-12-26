// 实时快照合并、状态轮询调度与统计刷新控制器（纯 TS，零 DOM/Preact 依赖）。
import type { RouteHealth } from "./llm-types";
import type { LiveSnapshot, PrimaryRoute, StatusResponse } from "./types";

export const STATUS_FALLBACK_POLL_MS = 30_000;
export const SSE_CONNECT_TIMEOUT_MS = 10_000;
export const STATS_REFRESH_DEBOUNCE_MS = 1000;

export interface TimerApi {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (id: ReturnType<typeof setInterval>) => void;
}

const defaultTimers: TimerApi = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (id) => globalThis.clearInterval(id),
};

/** 将 SSE `live` 事件中的 primary_route 与 route_health 合并到现有 StatusResponse。 */
export function mergeLiveIntoStatus(
  prev: StatusResponse | null,
  live: LiveSnapshot,
): StatusResponse | null {
  if (!prev) return null;
  const hasPrimary = Boolean(live.primary_route && typeof live.primary_route === "object");
  const hasHealth = Boolean(live.route_health && typeof live.route_health === "object");
  if (!hasPrimary && !hasHealth) return prev;
  return {
    ...prev,
    ...(hasPrimary ? { primary_route: live.primary_route } : {}),
    ...(hasHealth ? { route_health: live.route_health } : {}),
  };
}

/**
 * 状态拉取与实时推送代际序号守卫：
 * 飞行中的慢 `loadStatus()` 返回时，若期间已有更新的实时 `status`/`live` 推送到达，
 * 保留更新的 `primary_route` 与 `route_health` 不回退。
 */
export interface StatusGenerationGuard {
  beginFetch: () => number;
  recordPush: (patch: { primary_route?: PrimaryRoute; route_health?: Record<string, RouteHealth> }) => void;
  mergeFetched: (fetchGen: number, fetched: StatusResponse) => StatusResponse;
  reset: () => void;
}

export function createStatusGenerationGuard(): StatusGenerationGuard {
  let seq = 0;
  let primaryRouteGen = 0;
  let latestPrimaryRoute: PrimaryRoute | undefined;
  let routeHealthGen = 0;
  let latestRouteHealth: Record<string, RouteHealth> | undefined;

  return {
    beginFetch: () => {
      seq += 1;
      return seq;
    },
    recordPush: (patch) => {
      seq += 1;
      const g = seq;
      if (patch.primary_route && typeof patch.primary_route === "object") {
        primaryRouteGen = g;
        latestPrimaryRoute = patch.primary_route;
      }
      if (patch.route_health && typeof patch.route_health === "object") {
        routeHealthGen = g;
        latestRouteHealth = patch.route_health;
      }
    },
    mergeFetched: (fetchGen, fetched) => {
      let next = fetched;
      if (primaryRouteGen > fetchGen && latestPrimaryRoute) {
        next = { ...next, primary_route: latestPrimaryRoute };
      }
      if (routeHealthGen > fetchGen && latestRouteHealth) {
        next = { ...next, route_health: latestRouteHealth };
      }
      return next;
    },
    reset: () => {
      seq = 0;
      primaryRouteGen = 0;
      latestPrimaryRoute = undefined;
      routeHealthGen = 0;
      latestRouteHealth = undefined;
    },
  };
}

export interface StatusSyncSchedulerOptions {
  fallbackIntervalMs?: number;
  connectTimeoutMs?: number;
  timers?: Pick<TimerApi, "setInterval" | "clearInterval"> &
    Partial<Pick<TimerApi, "setTimeout" | "clearTimeout">>;
  isHidden: () => boolean;
  onRefresh: () => void;
}

export interface StatusSyncScheduler {
  start: () => void;
  stop: () => void;
  onSseConnecting: () => void;
  onSseOpen: () => void;
  onSseError: () => void;
  onVisibilityChange: (hidden: boolean) => void;
}

/**
 * `/api/v1/status` 同步调度器：
 * - SSE 连通时零轮询；
 * - SSE 长期停在 CONNECTING（默认超过 10 秒）或断开且页面可见时按低频（默认 30 秒）轮询，恢复后立即停止并补拉一次；
 * - 页面隐藏期间不发任何请求；切回可见时立即拉取一次。
 */
export function createStatusSyncScheduler(
  options: StatusSyncSchedulerOptions,
): StatusSyncScheduler {
  const intervalMs = options.fallbackIntervalMs ?? STATUS_FALLBACK_POLL_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? SSE_CONNECT_TIMEOUT_MS;
  const setIntervalFn = options.timers?.setInterval ?? defaultTimers.setInterval;
  const clearIntervalFn = options.timers?.clearInterval ?? defaultTimers.clearInterval;
  const setTimeoutFn = options.timers?.setTimeout ?? defaultTimers.setTimeout;
  const clearTimeoutFn = options.timers?.clearTimeout ?? defaultTimers.clearTimeout;
  let running = false;
  let sseConnected = false;
  let needsReconnectSync = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;

  const stopConnectTimer = () => {
    if (connectTimer !== undefined) {
      clearTimeoutFn(connectTimer);
      connectTimer = undefined;
    }
  };

  const stopPoll = () => {
    if (pollTimer !== undefined) {
      clearIntervalFn(pollTimer);
      pollTimer = undefined;
    }
  };

  const startPollIfNeeded = () => {
    if (!running || sseConnected || options.isHidden()) return;
    if (pollTimer !== undefined) return;
    pollTimer = setIntervalFn(() => {
      if (!running || sseConnected || options.isHidden()) {
        stopPoll();
        return;
      }
      options.onRefresh();
    }, intervalMs);
  };

  return {
    start: () => {
      running = true;
      startPollIfNeeded();
    },
    stop: () => {
      running = false;
      stopConnectTimer();
      stopPoll();
    },
    onSseConnecting: () => {
      if (sseConnected || connectTimer !== undefined) return;
      connectTimer = setTimeoutFn(() => {
        connectTimer = undefined;
        if (!running || sseConnected) return;
        needsReconnectSync = true;
        startPollIfNeeded();
      }, connectTimeoutMs);
    },
    onSseOpen: () => {
      const shouldSync = running && needsReconnectSync && !options.isHidden();
      sseConnected = true;
      needsReconnectSync = false;
      stopConnectTimer();
      stopPoll();
      if (shouldSync) {
        options.onRefresh();
      }
    },
    onSseError: () => {
      sseConnected = false;
      needsReconnectSync = true;
      stopConnectTimer();
      startPollIfNeeded();
    },
    onVisibilityChange: (hidden) => {
      if (hidden) {
        stopPoll();
        return;
      }
      if (running) {
        options.onRefresh();
      }
      if (!sseConnected) {
        startPollIfNeeded();
      }
    },
  };
}

export type StatsFetchReason = "window" | "live";

export interface StatsRefreshControllerOptions {
  debounceMs?: number;
  timers?: Pick<TimerApi, "setTimeout" | "clearTimeout">;
  onFetch: (reason: StatsFetchReason, showLoading: boolean) => void;
}

export interface StatsRefreshController {
  onInitialFetchComplete: () => void;
  onVersion: (version: number | undefined, isActive: boolean) => void;
  onActive: (isActive: boolean) => void;
  onWindowChange: () => void;
  dispose: () => void;
}

/**
 * `StatsCard` 刷新控制器：
 * - `stats_version` 变化后固定窗口（默认 1 秒，不重置防饿死）内聚合触发一次静默重拉，不进入加载态；
 * - 若初始拉取先于首个 `live` 完成且首个 `stats_version > 0`，触发一次补拉避免漏刷首轮翻译；
 * - 隐藏期间只记录待刷新，切回可见时补拉一次；
 * - 切换时间窗时取消挂起的定时刷新并立即触发加载态拉取。
 */
export function createStatsRefreshController(
  options: StatsRefreshControllerOptions,
): StatsRefreshController {
  const debounceMs = options.debounceMs ?? STATS_REFRESH_DEBOUNCE_MS;
  const timers = options.timers ?? defaultTimers;
  let initialFetchDone = false;
  let lastSeenVersion: number | null = null;
  let lastFetchedVersion: number | null = null;
  let pendingWhileHidden = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== undefined) {
      timers.clearTimeout(timer);
      timer = undefined;
    }
  };

  const scheduleFetch = () => {
    if (disposed || timer !== undefined) return;
    timer = timers.setTimeout(() => {
      timer = undefined;
      if (disposed) return;
      if (lastSeenVersion === null || lastSeenVersion === lastFetchedVersion) return;
      lastFetchedVersion = lastSeenVersion;
      options.onFetch("live", false);
    }, debounceMs);
  };

  return {
    onInitialFetchComplete: () => {
      initialFetchDone = true;
    },
    onVersion: (version, isActive) => {
      if (disposed || typeof version !== "number" || !Number.isFinite(version)) return;
      if (lastSeenVersion === null) {
        lastSeenVersion = version;
        if (initialFetchDone && version > 0) {
          // 初始拉取完成时尚未收到首个 live，且已有翻译产生（version > 0），补拉一次对齐。
          if (!isActive) {
            clearTimer();
            pendingWhileHidden = true;
            return;
          }
          scheduleFetch();
          return;
        }
        lastFetchedVersion = version;
        return;
      }
      if (version === lastSeenVersion) return;
      lastSeenVersion = version;
      if (!isActive) {
        clearTimer();
        pendingWhileHidden = true;
        return;
      }
      scheduleFetch();
    },
    onActive: (isActive) => {
      if (disposed) return;
      if (!isActive) {
        if (timer !== undefined) {
          clearTimer();
          pendingWhileHidden = true;
        } else if (
          lastSeenVersion !== null &&
          lastFetchedVersion !== null &&
          lastSeenVersion !== lastFetchedVersion
        ) {
          pendingWhileHidden = true;
        }
        return;
      }
      if (
        pendingWhileHidden ||
        (lastSeenVersion !== null &&
          lastFetchedVersion !== null &&
          lastSeenVersion !== lastFetchedVersion)
      ) {
        pendingWhileHidden = false;
        clearTimer();
        lastFetchedVersion = lastSeenVersion;
        options.onFetch("live", false);
      }
    },
    onWindowChange: () => {
      if (disposed) return;
      clearTimer();
      pendingWhileHidden = false;
      if (lastSeenVersion !== null) {
        lastFetchedVersion = lastSeenVersion;
      }
      options.onFetch("window", true);
    },
    dispose: () => {
      disposed = true;
      clearTimer();
    },
  };
}
