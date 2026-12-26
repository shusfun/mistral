import assert from "node:assert/strict";
import test from "node:test";
import { api, flushUiTraces } from "../src/api";
import {
  computeRouteMetrics,
  formatConcurrencyLine,
  isLocalStandby,
} from "../src/pages/channels/channel-route";
import {
  createStatsRefreshController,
  createStatusSyncScheduler,
  mergeLiveIntoStatus,
} from "../src/live-data";
import { summarizeStatsWindow } from "../src/stats-view";
import type { ChannelView } from "../src/llm-types";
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

const cloudChannel: ChannelView = {
  id: "ch_cloud",
  label: "Cloud Primary",
  kind: "llm",
  protocol: "openai_chat",
  base_url: "https://api.example.com",
  has_key: true,
  model: "gpt-4o-mini",
  enabled: true,
  params: { temperature: 0, max_tokens: 0, disable_thinking: true },
};

const cloudPrimary: PrimaryRoute = {
  id: "ch_cloud",
  kind: "cloud",
  label: "Cloud Primary",
  model: "gpt-4o-mini",
  min_cache_tier: "cloud",
};

const localPrimary: PrimaryRoute = {
  id: "local",
  kind: "local",
  label: "Local model",
  model: "HY-MT1.5",
  min_cache_tier: "",
};

const nonePrimary: PrimaryRoute = {
  id: "",
  kind: "none",
  label: "",
  model: "",
  min_cache_tier: "",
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

test("O3 #4: isLocalStandby 与 computeRouteMetrics 优先使用后端 primary_route，缺字段退回旧逻辑", () => {
  // 给定 kind=cloud：即使前端 rows 里 local 在前，本地仍判为备用
  assert.equal(
    isLocalStandby({
      rows: [
        { id: "local", inRoute: true },
        { id: "ch_cloud", inRoute: true, channel: cloudChannel },
      ],
      health: { local: { state: "ok" }, ch_cloud: { state: "ok" } },
      localDeployed: true,
      localState: "stopped",
      primaryRoute: cloudPrimary,
    }),
    true,
  );

  // 本地运行中或未部署时仍非备用
  assert.equal(
    isLocalStandby({
      rows: [{ id: "local", inRoute: true }],
      health: {},
      localDeployed: true,
      localState: "running",
      primaryRoute: cloudPrimary,
    }),
    false,
  );
  assert.equal(
    isLocalStandby({
      rows: [{ id: "local", inRoute: true }],
      health: {},
      localDeployed: false,
      localState: "stopped",
      primaryRoute: cloudPrimary,
    }),
    false,
  );

  // 给定 kind=local / none：即使前端 rows 里云端在前，本地也不是备用
  assert.equal(
    isLocalStandby({
      rows: [
        { id: "ch_cloud", inRoute: true, channel: cloudChannel },
        { id: "local", inRoute: true },
      ],
      health: { ch_cloud: { state: "ok" }, local: { state: "ok" } },
      localDeployed: true,
      localState: "stopped",
      primaryRoute: localPrimary,
    }),
    false,
  );
  assert.equal(
    isLocalStandby({
      rows: [
        { id: "ch_cloud", inRoute: true, channel: cloudChannel },
        { id: "local", inRoute: true },
      ],
      health: { ch_cloud: { state: "ok" }, local: { state: "ok" } },
      localDeployed: true,
      localState: "stopped",
      primaryRoute: nonePrimary,
    }),
    false,
  );

  // 缺 primary_route：与旧逻辑完全一致
  assert.equal(
    isLocalStandby({
      rows: [
        { id: "ch_cloud", inRoute: true, channel: cloudChannel },
        { id: "local", inRoute: true },
      ],
      health: { ch_cloud: { state: "ok" }, local: { state: "ok" } },
      localDeployed: true,
      localState: "stopped",
    }),
    true,
  );
  assert.equal(
    isLocalStandby({
      rows: [
        { id: "local", inRoute: true },
        { id: "ch_cloud", inRoute: true, channel: cloudChannel },
      ],
      health: { ch_cloud: { state: "ok" }, local: { state: "ok" } },
      localDeployed: true,
      localState: "stopped",
    }),
    false,
  );

  // computeRouteMetrics 优先读 primaryRoute
  const rowsLocalFirst = [
    { id: "local", inRoute: true },
    { id: "ch_cloud", inRoute: true, channel: cloudChannel },
  ];
  const mCloud = computeRouteMetrics(rowsLocalFirst, {
    localDeployed: true,
    primaryRoute: cloudPrimary,
  });
  assert.equal(mCloud.firstEnabledId, "ch_cloud");
  assert.equal(mCloud.localFirst, false);
  assert.equal(mCloud.fastlaneEffective, false);

  const mNone = computeRouteMetrics(rowsLocalFirst, {
    localDeployed: true,
    primaryRoute: nonePrimary,
  });
  assert.equal(mNone.firstEnabledId, null);
  assert.equal(mNone.localFirst, false);
  assert.equal(mNone.fastlaneEffective, false);

  const mLocal = computeRouteMetrics(
    [
      { id: "ch_cloud", inRoute: true, channel: cloudChannel },
      { id: "local", inRoute: true },
    ],
    { localDeployed: true, primaryRoute: localPrimary },
  );
  assert.equal(mLocal.firstEnabledId, "local");
  assert.equal(mLocal.localFirst, true);
  assert.equal(mLocal.fastlaneEffective, true);

  // 缺 primaryRoute：退回旧逻辑
  const mFallback = computeRouteMetrics(rowsLocalFirst, { localDeployed: true });
  assert.equal(mFallback.firstEnabledId, "local");
  assert.equal(mFallback.localFirst, true);
  assert.equal(mFallback.fastlaneEffective, true);
});

test("O3 #5: formatConcurrencyLine 带 active 的中英文输出与边界", () => {
  assert.equal(
    formatConcurrencyLine({ concurrency_limit: 8, active: 2, waiting: 1 }, false),
    "在飞 2 / 上限 8 · 排队 1",
  );
  assert.equal(
    formatConcurrencyLine({ concurrency_limit: 8, active: 2, waiting: 1 }, true),
    "Active 2 / 8 · Queue 1",
  );
  assert.equal(
    formatConcurrencyLine({ concurrency_limit: 8, active: 0 }, false),
    "在飞 0 / 上限 8 · 排队 0",
  );
  assert.equal(
    formatConcurrencyLine({ concurrency_limit: 8, active: 0 }, true),
    "Active 0 / 8 · Queue 0",
  );
  assert.equal(
    formatConcurrencyLine({ concurrency_limit: 8, active: -3, waiting: 2 }, false),
    "在飞 0 / 上限 8 · 排队 2",
  );
  assert.equal(
    formatConcurrencyLine({ concurrency_limit: 8, active: 2.9, waiting: 1.4 }, false),
    "在飞 2 / 上限 8 · 排队 1",
  );
  assert.equal(
    formatConcurrencyLine({ concurrency_limit: 8, active: Number.NaN, waiting: 0 }, false),
    "并发 8 · 排队 0",
  );
});

test("O3 #6: mergeLiveIntoStatus 与 summarizeStatsWindow 请求数字段", () => {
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

  const withReqs = summarizeStatsWindow({
    window: "today",
    window_start: "",
    window_end: "",
    timezone: "CST",
    total_segments: 12,
    total_requests: 5,
    clients: [
      {
        client_key: "manager:1",
        client_type: "manager",
        client_id: "1",
        display_name: "",
        total_segments: 12,
        success_count: 10,
        failure_count: 0,
        request_count: 5,
        cache_hits: 2,
        term_kept: 0,
        term_missed: 0,
        verbatim_count: 0,
        fallback_count: 0,
        chars: 100,
        success_rate: 1,
        cache_hit_rate: 2 / 12,
        p50_ms: 100,
        p95_ms: 200,
        primary_route_id: "ch_cloud",
        primary_route_label: "Cloud Primary",
        primary_model: "gpt-4o-mini",
        errors: {},
        routes: [],
      },
    ],
  });
  assert.equal(withReqs.totalRequests, 5);

  const withoutReqs = summarizeStatsWindow({
    window: "today",
    window_start: "",
    window_end: "",
    timezone: "CST",
    total_segments: 12,
    clients: [
      {
        client_key: "manager:1",
        client_type: "manager",
        client_id: "1",
        display_name: "",
        total_segments: 12,
        success_count: 10,
        failure_count: 0,
        cache_hits: 2,
        term_kept: 0,
        verbatim_count: 0,
        fallback_count: 0,
        chars: 100,
        success_rate: 1,
        cache_hit_rate: 2 / 12,
        p50_ms: 100,
        p95_ms: 200,
        primary_route_id: "ch_cloud",
        primary_route_label: "Cloud Primary",
        primary_model: "gpt-4o-mini",
        errors: {},
        routes: [],
      },
    ],
  });
  assert.equal(withoutReqs.totalRequests, null);
});
