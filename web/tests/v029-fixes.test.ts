import assert from "node:assert/strict";
import test from "node:test";
import * as liveDataMod from "../src/live-data";
import * as longTaskMod from "../src/long-task";
import type { RouteHealth } from "../src/llm-types";
import type { PrimaryRoute, StatusResponse } from "../src/types";

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map<
    number,
    { fn: () => void; at: number; intervalMs?: number }
  >();
  return {
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextId++;
      tasks.set(id, { fn, at: now + Math.max(0, ms) });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (id: ReturnType<typeof setTimeout>) => {
      tasks.delete(id as unknown as number);
    },
    setInterval: (fn: () => void, ms: number) => {
      const id = nextId++;
      const step = Math.max(1, ms);
      tasks.set(id, { fn, at: now + step, intervalMs: step });
      return id as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: (id: ReturnType<typeof setInterval>) => {
      tasks.delete(id as unknown as number);
    },
    advance: (ms: number) => {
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
  };
}

test("v029 #1: StatsRefreshController 首次挂载若初始拉取先于首个 live(stats_version>0) 完成，应补拉一次", () => {
  const timers = createFakeTimers();
  const calls: Array<{ reason: string; showLoading: boolean }> = [];
  const ctrl = liveDataMod.createStatsRefreshController({
    debounceMs: 1000,
    timers,
    onFetch: (reason, showLoading) => calls.push({ reason, showLoading }),
  });

  ctrl.onInitialFetchComplete();
  ctrl.onVersion(1, true);
  timers.advance(1000);
  assert.deepEqual(calls, [{ reason: "live", showLoading: false }]);

  const callsZero: Array<{ reason: string; showLoading: boolean }> = [];
  const ctrlZero = liveDataMod.createStatsRefreshController({
    debounceMs: 1000,
    timers,
    onFetch: (reason, showLoading) => callsZero.push({ reason, showLoading }),
  });
  ctrlZero.onInitialFetchComplete();
  ctrlZero.onVersion(0, true);
  timers.advance(2000);
  assert.equal(callsZero.length, 0);
});

test("v029 #2: 慢 loadStatus() 晚于更新的 live/status 返回时不回退 primary_route/route_health", () => {
  const guard = liveDataMod.createStatusGenerationGuard();
  const stalePrimary: PrimaryRoute = { id: "ch_a", kind: "cloud", label: "A", model: "m1", min_cache_tier: "cloud" };
  const freshPrimary: PrimaryRoute = { id: "local", kind: "local", label: "Local", model: "lm", min_cache_tier: "" };
  const staleHealth: Record<string, RouteHealth> = { ch_a: { state: "ok" } };
  const freshHealth: Record<string, RouteHealth> = { ch_a: { state: "cooldown", until: "2026-12-25T00:00:00Z" } };

  const reqGen = guard.beginFetch();
  guard.recordPush({ primary_route: freshPrimary, route_health: freshHealth });

  const staleResp = {
    primary_route: stalePrimary,
    route_health: staleHealth,
    version: "0.2.9",
  } as StatusResponse;

  const merged = guard.mergeFetched(reqGen, staleResp);
  assert.deepEqual(merged.primary_route, freshPrimary);
  assert.deepEqual(merged.route_health, freshHealth);

  const nextGen = guard.beginFetch();
  const newerResp = {
    primary_route: stalePrimary,
    route_health: staleHealth,
    version: "0.2.9",
  } as StatusResponse;
  const mergedNext = guard.mergeFetched(nextGen, newerResp);
  assert.deepEqual(mergedNext.primary_route, stalePrimary);
  assert.deepEqual(mergedNext.route_health, staleHealth);
});

test("v029 #3: SSE 长期卡在 CONNECTING 超过 10 秒自动切入 30 秒轮询，open 后停止", () => {
  const timers = createFakeTimers();
  let refreshes = 0;
  const scheduler = liveDataMod.createStatusSyncScheduler({
    fallbackIntervalMs: 30_000,
    connectTimeoutMs: 10_000,
    timers,
    isHidden: () => false,
    onRefresh: () => {
      refreshes += 1;
    },
  });

  scheduler.start();
  scheduler.onSseConnecting();
  timers.advance(9_999);
  assert.equal(refreshes, 0);
  timers.advance(1);
  timers.advance(30_000);
  assert.equal(refreshes, 1);

  scheduler.onSseOpen();
  assert.equal(refreshes, 2);
  timers.advance(60_000);
  assert.equal(refreshes, 2);
  scheduler.stop();
});

test("v029 #10: normalizeTempStorage 对齐后端 TempStorageSummary 字段并兼容旧字段", () => {
  assert.deepEqual(
    longTaskMod.normalizeTempStorage({
      partial_bytes: 1200,
      partial_count: 2,
      staging_bytes: 800,
      staging_count: 1,
      total_bytes: 2000,
    }),
    { files: 3, bytes: 2000 },
  );
  assert.deepEqual(longTaskMod.normalizeTempStorage({ files: 4, bytes: 4096 }), { files: 4, bytes: 4096 });
  assert.deepEqual(longTaskMod.normalizeTempStorage(undefined), { files: 0, bytes: 0 });
});
