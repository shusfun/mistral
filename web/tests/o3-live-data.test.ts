import assert from "node:assert/strict";
import test from "node:test";
import { api, flushUiTraces } from "../src/api";
import {
  createStatsRefreshController,
  createStatusSyncScheduler,
  mergeLiveIntoStatus,
} from "../src/live-data";
import type { LiveSnapshot, PrimaryRoute, StatusResponse } from "../src/types";

interface FakeTimers {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (id: ReturnType<typeof setInterval>) => void;
  advance: (ms: number) => void;
  pendingCount: () => number;
}

function createFakeTimers(): FakeTimers {
  let now = 0;
  let nextId = 1;
  const tasks = new Map<
    number,
    { fn: () => void; at: number; intervalMs?: number }
  >();

  return {
    setTimeout: (fn, ms) => {
      const id = nextId++;
      tasks.set(id, { fn, at: now + Math.max(0, ms) });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (id) => {
      tasks.delete(id as unknown as number);
    },
    setInterval: (fn, ms) => {
      const id = nextId++;
      const step = Math.max(1, ms);
      tasks.set(id, { fn, at: now + step, intervalMs: step });
      return id as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: (id) => {
      tasks.delete(id as unknown as number);
    },
    advance: (ms) => {
      const target = now + Math.max(0, ms);
      while (true) {
        let earliestId: number | null = null;
        let earliestAt = Infinity;
        for (const [id, task] of tasks.entries()) {
          if (task.at <= target && task.at < earliestAt) {
            earliestAt = task.at;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const task = tasks.get(earliestId);
        if (!task) continue;
        now = task.at;
        if (task.intervalMs !== undefined) {
          task.at = now + task.intervalMs;
        } else {
          tasks.delete(earliestId);
        }
        task.fn();
      }
      now = target;
    },
    pendingCount: () => tasks.size,
  };
}

const cloudPrimary: PrimaryRoute = {
  id: "ch_cloud",
  kind: "cloud",
  label: "Cloud Primary",
  model: "gpt-4o-mini",
  min_cache_tier: "cloud",
};

test("O3 #1: StatsCard 刷新控制器在 stats_version 变化后 1 秒内聚合刷新一次且不进加载态", () => {
  const timers = createFakeTimers();
  const calls: Array<{ reason: string; showLoading: boolean }> = [];
  const ctrl = createStatsRefreshController({
    debounceMs: 1000,
    timers,
    onFetch: (reason, showLoading) => calls.push({ reason, showLoading }),
  });

  // 初始同步基准版本 1
  ctrl.onVersion(1, true);
  assert.equal(calls.length, 0);

  // 1 -> 2：1 秒内重拉 1 次，不进加载态
  ctrl.onVersion(2, true);
  assert.equal(calls.length, 0);
  timers.advance(1000);
  assert.deepEqual(calls, [{ reason: "live", showLoading: false }]);

  // 同一秒内连变 5 次：只拉 1 次，不饿死
  ctrl.onVersion(3, true);
  timers.advance(200);
  ctrl.onVersion(4, true);
  timers.advance(200);
  ctrl.onVersion(5, true);
  timers.advance(200);
  ctrl.onVersion(6, true);
  timers.advance(200);
  ctrl.onVersion(7, true);
  assert.equal(calls.length, 1);
  timers.advance(200);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { reason: "live", showLoading: false });

  // 空闲 5 秒零请求、零挂起定时器
  timers.advance(5000);
  assert.equal(calls.length, 2);
  assert.equal(timers.pendingCount(), 0);

  // 隐藏期间变化不拉取，切回可见时立即补拉 1 次且不进加载态
  ctrl.onVersion(8, false);
  timers.advance(2000);
  assert.equal(calls.length, 2);
  ctrl.onActive(true);
  assert.deepEqual(calls[2], { reason: "live", showLoading: false });

  // 切时间窗进入加载态
  ctrl.onWindowChange();
  assert.deepEqual(calls[3], { reason: "window", showLoading: true });

  // dispose 后不再触发
  ctrl.onVersion(9, true);
  ctrl.dispose();
  timers.advance(2000);
  assert.equal(calls.length, 4);
});

test("O3 #2: 轮询调度在 SSE 连通时 0 次、断开后低频轮询、隐藏时 0 次、切回可见立即 1 次", () => {
  const timers = createFakeTimers();
  let hidden = false;
  let refreshes = 0;
  const scheduler = createStatusSyncScheduler({
    fallbackIntervalMs: 30_000,
    timers,
    isHidden: () => hidden,
    onRefresh: () => {
      refreshes += 1;
    },
  });

  scheduler.start();
  // 首次建连 SSE（此前未断开），不重复拉取
  scheduler.onSseOpen();
  timers.advance(60_000);
  assert.equal(refreshes, 0);

  // SSE 断开：退回 30 秒低频轮询
  scheduler.onSseError();
  timers.advance(29_999);
  assert.equal(refreshes, 0);
  timers.advance(1);
  assert.equal(refreshes, 1);
  timers.advance(30_000);
  assert.equal(refreshes, 2);

  // 页面隐藏：立即停掉低频轮询，期间 0 次
  hidden = true;
  scheduler.onVisibilityChange(true);
  timers.advance(120_000);
  assert.equal(refreshes, 2);

  // 切回可见：立即 1 次，且因为 SSE 仍断开，恢复 30 秒轮询
  hidden = false;
  scheduler.onVisibilityChange(false);
  assert.equal(refreshes, 3);
  timers.advance(30_000);
  assert.equal(refreshes, 4);

  // SSE 恢复重连：立即补 1 次并停止低频轮询
  scheduler.onSseOpen();
  assert.equal(refreshes, 5);
  timers.advance(60_000);
  assert.equal(refreshes, 5);

  // SSE 保持连通时切后台再切回：隐藏期间 0 次，切回立即 1 次
  hidden = true;
  scheduler.onVisibilityChange(true);
  timers.advance(60_000);
  assert.equal(refreshes, 5);
  hidden = false;
  scheduler.onVisibilityChange(false);
  assert.equal(refreshes, 6);

  scheduler.stop();
  assert.equal(timers.pendingCount(), 0);
});

test("O3 #3: api() silent 选项不产生 POST /api/v1/ui-events，用户操作请求照常上报", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body?: string }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    requests.push({
      url,
      method: init?.method || "GET",
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    flushUiTraces();
    requests.length = 0;

    // 静默请求：不产生 ui-events
    await api("/api/v1/status", undefined, { silent: true });
    flushUiTraces();
    assert.equal(
      requests.filter((r) => r.url === "/api/v1/ui-events").length,
      0,
    );

    // 静默请求失败（网络异常）同样不产生 ui-events
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push({ url, method: init?.method || "GET" });
      throw new Error("boom");
    }) as typeof fetch;
    await assert.rejects(() => api("/api/v1/status", undefined, { silent: true }));
    flushUiTraces();
    assert.equal(
      requests.filter((r) => r.url === "/api/v1/ui-events").length,
      0,
    );

    // 用户操作请求：照常产生 POST /api/v1/ui-events
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push({
        url,
        method: init?.method || "GET",
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    await api("/api/v1/runtime/start", {});
    flushUiTraces();
    const uiEvents = requests.filter((r) => r.url === "/api/v1/ui-events");
    assert.equal(uiEvents.length, 1);
    assert.equal(uiEvents[0].method, "POST");
    const payload = JSON.parse(uiEvents[0].body || "{}") as {
      events?: Array<{ phase: string }>;
    };
    assert.ok((payload.events || []).some((e) => e.phase === "request.start"));
    assert.ok((payload.events || []).some((e) => e.phase === "request.end"));
  } finally {
    globalThis.fetch = originalFetch;
    flushUiTraces();
  }
});

test("O3 #6: mergeLiveIntoStatus 合并 primary_route 与 route_health", () => {
  const snapshot: LiveSnapshot = {
    stats_version: 42,
    primary_route: cloudPrimary,
    route_health: {
      ch_cloud: {
        state: "ok",
        concurrency_limit: 8,
        active: 3,
        waiting: 1,
        success_streak: 5,
        failures: 0,
        probing: false,
      },
    },
    window_1m: {
      segments: 10,
      chars: 320,
      requests: 4,
      successes: 9,
      failures: 1,
      cache_hits: 2,
      fallbacks: 0,
      p50_ms: 420,
    },
    recent_segments: [],
    curate_running: false,
    inflight_unique: 2,
    store_cache: { lookups: 100, hits: 60 },
  };

  assert.equal(mergeLiveIntoStatus(null, snapshot), null);
  const prev = {
    platform: "windows",
    version: "0.2.7",
    route_health: { local: { state: "ok" } },
  } as unknown as StatusResponse;
  const merged = mergeLiveIntoStatus(prev, snapshot);
  assert.ok(merged);
  assert.deepEqual(merged.primary_route, cloudPrimary);
  assert.deepEqual(merged.route_health, snapshot.route_health);
  assert.equal(merged.platform, "windows");
});
