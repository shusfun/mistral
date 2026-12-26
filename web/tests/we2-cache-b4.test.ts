import assert from "node:assert/strict";
import test from "node:test";
import type { LiveSnapshot } from "../src/types";
import { cacheHitSummary } from "../src/pages/cache/model";

function makeLive(overrides: Partial<LiveSnapshot> = {}): LiveSnapshot {
  return {
    stats_version: 1,
    primary_route: {
      id: "ch_1",
      kind: "cloud",
      label: "OpenAI 主渠道",
      model: "gpt-4o-mini",
      min_cache_tier: "cloud",
    },
    route_health: {},
    window_1m: {
      segments: 10,
      chars: 200,
      requests: 5,
      successes: 10,
      failures: 0,
      cache_hits: 2,
      fallbacks: 0,
    },
    recent_segments: [],
    curate_running: false,
    inflight_unique: 0,
    // 刻意填入与 since_start 不同的 store_cache 计数，确保不会被误用。
    store_cache: {
      lookups: 28,
      hits: 3,
    },
    ...overrides,
  };
}

test("B4: cacheHitSummary 只取 since_start，不受 store_cache / scope hits/misses 影响", () => {
  const startedAt = "2026-12-26T15:10:00.000Z";
  const live = makeLive({
    since_start: {
      segments: 1284,
      successes: 1280,
      failures: 4,
      cache_hits: 436,
      started_at: startedAt,
    },
    store_cache: {
      lookups: 28,
      hits: 3,
    },
  });

  const summary = cacheHitSummary(live);
  assert.equal(summary.hits, 436);
  assert.equal(summary.segments, 1284);
  assert.equal(summary.startedAt, startedAt);
  assert.ok(summary.ratio !== null);
  assert.ok(Math.abs(summary.ratio - 436 / 1284) < 1e-6);
  assert.ok(Math.abs(summary.ratio - 0.33956386) < 1e-4);
  // 绝不能等于旧口径 3 / 28 ≈ 0.1071
  assert.notEqual(Math.round(summary.ratio * 1000), Math.round((3 / 28) * 1000));
});

test("B4: 负向 - segments=0 返回 ratio=null（不显示 0%）", () => {
  const live = makeLive({
    since_start: {
      segments: 0,
      successes: 0,
      failures: 0,
      cache_hits: 0,
      started_at: "2026-12-26T15:10:00.000Z",
    },
    store_cache: {
      lookups: 28,
      hits: 3,
    },
  });

  const summary = cacheHitSummary(live);
  assert.equal(summary.ratio, null);
  assert.equal(summary.hits, 0);
  assert.equal(summary.segments, 0);
  assert.equal(summary.startedAt, "2026-12-26T15:10:00.000Z");
});

test("B4: 负向 - live 为 undefined / null 或缺少 since_start 时返回 ratio=null", () => {
  assert.deepEqual(cacheHitSummary(undefined), {
    ratio: null,
    hits: 0,
    segments: 0,
    startedAt: null,
  });
  assert.deepEqual(cacheHitSummary(null), {
    ratio: null,
    hits: 0,
    segments: 0,
    startedAt: null,
  });
  assert.deepEqual(cacheHitSummary(makeLive({ since_start: undefined })), {
    ratio: null,
    hits: 0,
    segments: 0,
    startedAt: null,
  });
});
