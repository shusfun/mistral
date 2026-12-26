import assert from "node:assert/strict";
import test from "node:test";
import * as apiMod from "../src/api";
import * as channelStatusMod from "../src/pages/channels/channel-route";
import * as glossaryViewMod from "../src/glossary-view";
import * as liveDataMod from "../src/live-data";
import * as longTaskMod from "../src/long-task";
import * as overviewViewMod from "../src/overview-view";
import type { ChannelView, RouteHealth } from "../src/llm-types";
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
  }) as ReturnType<typeof liveDataMod.createStatsRefreshController> & {
    onInitialFetchComplete?: () => void;
  };

  assert.equal(typeof ctrl.onInitialFetchComplete, "function");
  ctrl.onInitialFetchComplete!();
  ctrl.onVersion(1, true);
  timers.advance(1000);
  assert.deepEqual(calls, [{ reason: "live", showLoading: false }]);

  // 首个 live 为 0 时不触发无意义补拉
  const callsZero: Array<{ reason: string; showLoading: boolean }> = [];
  const ctrlZero = liveDataMod.createStatsRefreshController({
    debounceMs: 1000,
    timers,
    onFetch: (reason, showLoading) => callsZero.push({ reason, showLoading }),
  }) as ReturnType<typeof liveDataMod.createStatsRefreshController> & {
    onInitialFetchComplete?: () => void;
  };
  ctrlZero.onInitialFetchComplete!();
  ctrlZero.onVersion(0, true);
  timers.advance(2000);
  assert.equal(callsZero.length, 0);
});

test("v029 #2: 慢 loadStatus() 晚于更新的 live/status 返回时不回退 primary_route/route_health", () => {
  const createGuard = (liveDataMod as Record<string, unknown>).createStatusGenerationGuard as
    | (() => {
        beginFetch: () => number;
        recordPush: (patch: { primary_route?: PrimaryRoute; route_health?: Record<string, RouteHealth> }) => void;
        mergeFetched: (fetchGen: number, fetched: StatusResponse) => StatusResponse;
      })
    | undefined;
  assert.equal(typeof createGuard, "function");

  const guard = createGuard!();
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

  // 后续新发起的 loadStatus() 正常更新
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
  } as Parameters<typeof liveDataMod.createStatusSyncScheduler>[0]) as ReturnType<
    typeof liveDataMod.createStatusSyncScheduler
  > & { onSseConnecting?: () => void };

  assert.equal(typeof scheduler.onSseConnecting, "function");
  scheduler.start();
  scheduler.onSseConnecting!();
  timers.advance(9_999);
  assert.equal(refreshes, 0);
  // 10s 超时进入轮询模式，30s 后触发第一次轮询
  timers.advance(1);
  timers.advance(30_000);
  assert.equal(refreshes, 1);

  // 收到 open 后补拉一次并停止轮询
  scheduler.onSseOpen();
  assert.equal(refreshes, 2);
  timers.advance(60_000);
  assert.equal(refreshes, 2);
  scheduler.stop();
});

test("v029 #4: 桌面事件载荷解析兼容对象/JSON 字符串与两种流式事件格式", () => {
  const parsePayload = (apiMod as Record<string, unknown>).parseDesktopEventPayload as
    | (<T>(raw: unknown) => T | null)
    | undefined;
  const decodeStream = (apiMod as Record<string, unknown>).decodeDesktopTranslateStreamEvent as
    | ((ev: unknown) => { stream_id: string; event: Record<string, unknown> } | null)
    | undefined;
  const shouldFallback = (apiMod as Record<string, unknown>).shouldFallbackToFetchStream as
    | ((err: unknown) => boolean)
    | undefined;

  assert.equal(typeof parsePayload, "function");
  assert.equal(typeof decodeStream, "function");
  assert.equal(typeof shouldFallback, "function");

  assert.deepEqual(parsePayload!({ stats_version: 3 }), { stats_version: 3 });
  assert.deepEqual(parsePayload!('{"stats_version":4}'), { stats_version: 4 });
  assert.equal(parsePayload!("bad-json"), null);

  assert.deepEqual(
    decodeStream!({
      stream_id: "s1",
      type: "segment",
      payload: { type: "segment", index: 0, translation: "你好" },
    }),
    { stream_id: "s1", event: { type: "segment", index: 0, translation: "你好" } },
  );
  assert.deepEqual(
    decodeStream!({
      stream_id: "s2",
      line: '{"type":"done","detected_source_lang":"en"}',
    }),
    { stream_id: "s2", event: { type: "done", detected_source_lang: "en" } },
  );
  assert.deepEqual(
    decodeStream!({
      stream_id: "s3",
      type: "error",
      payload: { error: "upstream_failed", detail: "boom" },
    }),
    { stream_id: "s3", event: { type: "error", error: "upstream_failed", detail: "boom" } },
  );

  assert.equal(shouldFallback!(new apiMod.ApiError("desktop_command_unknown", 0)), true);
  assert.equal(shouldFallback!(new apiMod.ApiError("cancelled", 0)), false);
});

test("v029 #5: formatMergedInflightText 在 0/空时不显示「同段合并 0」", () => {
  assert.equal(overviewViewMod.formatMergedInflightText(0, false), "");
  assert.equal(overviewViewMod.formatMergedInflightText(undefined, false), "");
  assert.equal(overviewViewMod.formatMergedInflightText(-1, true), "");
  assert.equal(overviewViewMod.formatMergedInflightText(2, false), "同段合并 2");
  assert.equal(overviewViewMod.formatMergedInflightText(2, true), "Merged 2");
});

test("v029 #6: 云端排第一但冷却切到本地时，页头提示云端优先且暂由本地接管", () => {
  const resolveHeader = (overviewViewMod as Record<string, unknown>).resolveOverviewHeaderState as
    | ((input: {
        routeOrder: string[];
        channels: ChannelView[];
        health: Record<string, RouteHealth>;
        primaryRoute?: PrimaryRoute | null;
        primaryRowText?: string;
        primaryRowTone?: string;
        stateText: string;
        stateTone: string;
        en: boolean;
      }) => { tone: string; statusText: string; description: string })
    | undefined;
  assert.equal(typeof resolveHeader, "function");

  const ch: ChannelView = {
    id: "ch_oai",
    label: "OpenAI",
    kind: "llm",
    protocol: "openai_chat",
    base_url: "https://api.openai.com",
    has_key: true,
    model: "gpt-4o-mini",
    enabled: true,
    params: { temperature: 0, max_tokens: 0, disable_thinking: true },
  };
  const header = resolveHeader!({
    routeOrder: ["ch_oai", "local"],
    channels: [ch],
    health: { ch_oai: { state: "cooldown", until: "2026-12-25T00:00:00Z" } },
    primaryRoute: { id: "local", kind: "local", label: "本地模型", model: "HY-MT1.5", min_cache_tier: "" },
    stateText: "运行中",
    stateTone: "ok",
    en: false,
  });
  assert.match(header.statusText, /云端优先/);
  assert.match(header.statusText, /OpenAI/);
  assert.match(header.statusText, /冷却中/);
  assert.match(header.statusText, /本地接管/);
  assert.doesNotMatch(header.statusText, /^本地优先/);
});

test("v029 #7: CachePage 纯函数按 (route_id, model) 聚合多 scope 并生成正确清理参数", async () => {
  const cacheView = await import("../src/cache-view").catch(() => null);
  assert.ok(cacheView, "web/src/cache-view.ts should exist");

  const ch: ChannelView = {
    id: "ch_1",
    label: "MyProxy",
    kind: "llm",
    protocol: "openai_chat",
    base_url: "https://proxy.example.com",
    has_key: true,
    model: "gpt-4o-mini",
    enabled: true,
    params: { temperature: 0, max_tokens: 0, disable_thinking: true },
  };

  const rows = cacheView.aggregateCacheScopes(
    [
      { scope: "ch_1:gpt-4o-mini-tv2", route_id: "ch_1", model: "gpt-4o-mini", entries: 10, bytes: 100, hits: 5, misses: 2 },
      { scope: "ch_1:gpt-4o-mini-tv3", route_id: "ch_1", model: "gpt-4o-mini", entries: 20, bytes: 250, hits: 8, misses: 1 },
      { scope: "ch_1:gpt-4o-mini-tv3-gabc", route_id: "ch_1", model: "gpt-4o-mini", entries: 5, bytes: 50, hits: 2, misses: 0 },
      { scope: "legacy:old.host", entries: 3, bytes: 30, hits: 1, misses: 1 },
    ],
    [ch],
    false,
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].entries, 35);
  assert.equal(rows[0].bytes, 400);
  assert.equal(rows[0].hits, 15);
  assert.equal(rows[0].misses, 3);
  assert.equal(rows[0].scopeCount, 3);

  assert.deepEqual(cacheView.buildCacheClearTarget(rows[0]), {
    route_id: "ch_1",
    model: "gpt-4o-mini",
  });
  assert.deepEqual(cacheView.buildCacheClearTarget(rows[1]), {
    scope: "legacy:old.host",
  });
});

test("v029 #8: 术语整理跳过原因人话、failed 批次展示、导入带 target_lang 与保留原文切换", () => {
  const gv = glossaryViewMod as Record<string, unknown>;
  const formatSkip = gv.formatCurateSkipReason as ((r: string | undefined, en: boolean) => string) | undefined;
  const formatBatch = gv.formatCurateBatchSummary as
    | ((b: glossaryViewMod.GlossaryBatchView, en: boolean) => { tone: string; text: string })
    | undefined;
  const buildImport = gv.buildGlossaryImportPayload as
    | ((raw: string, targetLang: string) => Record<string, unknown>)
    | undefined;
  const toggleKeepOff = gv.resolveKeepOriginalToggleOff as
    | ((entry: { translation: string }) => { save: boolean; enterInlineEdit: boolean })
    | undefined;

  assert.equal(typeof formatSkip, "function");
  assert.equal(typeof formatBatch, "function");
  assert.equal(typeof buildImport, "function");
  assert.equal(typeof toggleKeepOff, "function");

  assert.equal(formatSkip!("not_due", false), "未到下次间隔");
  assert.equal(formatSkip!("busy", false), "当前有翻译任务进行中");
  assert.equal(formatSkip!("no_new_cloud_cache", false), "暂无新增云端译文");
  assert.equal(formatSkip!("daily_limit_reached", false), "已达今日调用上限");
  assert.equal(formatSkip!("curate_model_unavailable", false), "整理模型不可用");

  const failed = formatBatch!(
    {
      id: "b1",
      target_lang: "zh-CN",
      added_count: 0,
      updated_count: 0,
      pending_count: 0,
      rejected_count: 0,
      calls_used: 1,
      status: "failed",
      reason: "timeout",
      created_at: 1000,
    },
    false,
  );
  assert.equal(failed.tone, "error");
  assert.match(failed.text, /整理失败/);
  assert.match(failed.text, /timeout/);

  const importArr = buildImport!('[{"en":"Foo","translation":"福"}]', "ja-JP");
  assert.deepEqual(importArr, {
    target_lang: "ja-JP",
    entries: [{ en: "Foo", translation: "福" }],
  });

  assert.deepEqual(toggleKeepOff!({ translation: "" }), { save: false, enterInlineEdit: true });
  assert.deepEqual(toggleKeepOff!({ translation: "契约" }), { save: true, enterInlineEdit: false });
});

test("v029 #9: formatConcurrencyLine 显示并发降档倒计时且停用/DeepL 隐藏上限", () => {
  const now = Date.parse("2026-12-24T12:00:00.000Z");
  const line = channelStatusMod.formatConcurrencyLine(
    {
      concurrency_limit: 8,
      active: 1,
      waiting: 0,
      limit_cooldown_until: "2026-12-24T12:00:15.000Z",
    } as RouteHealth,
    false,
    { enabled: true, kind: "llm", now },
  );
  assert.match(line, /并发降档/);
  assert.match(line, /15 秒/);

  assert.equal(
    channelStatusMod.formatConcurrencyLine({ concurrency_limit: 8, active: 0, waiting: 0 }, false, {
      enabled: false,
      kind: "llm",
      now,
    }),
    "",
  );
  assert.equal(
    channelStatusMod.formatConcurrencyLine({ concurrency_limit: 8, active: 0, waiting: 0 }, false, {
      enabled: true,
      kind: "deepl",
      now,
    }),
    "",
  );
});

test("v029 #10: normalizeTempStorage 对齐后端 TempStorageSummary 字段并兼容旧字段", () => {
  const normalize = (longTaskMod as Record<string, unknown>).normalizeTempStorage as
    | ((raw: Record<string, unknown> | undefined) => { files: number; bytes: number })
    | undefined;
  assert.equal(typeof normalize, "function");

  assert.deepEqual(
    normalize!({
      partial_bytes: 1200,
      partial_count: 2,
      staging_bytes: 800,
      staging_count: 1,
      total_bytes: 2000,
    }),
    { files: 3, bytes: 2000 },
  );
  assert.deepEqual(normalize!({ files: 4, bytes: 4096 }), { files: 4, bytes: 4096 });
  assert.deepEqual(normalize!(undefined), { files: 0, bytes: 0 });
});
