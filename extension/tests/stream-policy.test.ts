import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addBoundedDirtyRoot,
  disconnectBackoffMs,
  MODEL_WINDOW,
  pickModelWindow,
  shouldRetryDisconnect,
  VIEWPORT_FAST_LANE_SLOTS,
} from "../src/inpage/stream-policy";

test("E-12 / v0.2.12: viewport segments respect MODEL_WINDOW and fast-lane cap", () => {
  const items = Array.from({ length: 80 }, (_, i) => ({ id: i }));
  const { picked } = pickModelWindow({
    queue: items,
    queuedCount: 10,
    getPriority: () => 0,
    isConnected: () => true,
    windowSize: MODEL_WINDOW,
  });
  assert.equal(picked.length, MODEL_WINDOW - 10);

  // Full standard window reserves VIEWPORT_FAST_LANE_SLOTS for newly visible p=0 items.
  const fullWithFastLane = pickModelWindow({
    queue: items,
    queuedCount: MODEL_WINDOW,
    getPriority: () => 0,
    isConnected: () => true,
    windowSize: MODEL_WINDOW,
  });
  assert.equal(fullWithFastLane.picked.length, VIEWPORT_FAST_LANE_SLOTS);

  // Once fast-lane quota is exhausted, no more items are admitted.
  const saturated = pickModelWindow({
    queue: items,
    queuedCount: MODEL_WINDOW + VIEWPORT_FAST_LANE_SLOTS,
    getPriority: () => 0,
    isConnected: () => true,
    windowSize: MODEL_WINDOW,
  });
  assert.equal(saturated.picked.length, 0);
});

test("E-12: EXTENSION_DISCONNECTED retries at most 3 times with backoff", () => {
  assert.equal(shouldRetryDisconnect(0), true);
  assert.equal(shouldRetryDisconnect(1), true);
  assert.equal(shouldRetryDisconnect(2), true);
  assert.equal(shouldRetryDisconnect(3), false);
  assert.equal(disconnectBackoffMs(1), 350);
  assert.equal(disconnectBackoffMs(2), 700);
  assert.equal(disconnectBackoffMs(3), 1400);
});

test("E-12: dirtyRoots set is strictly bounded", () => {
  const set = new Set<number>();
  for (let i = 0; i < 600; i++) {
    addBoundedDirtyRoot(set, i, 50);
  }
  assert.equal(set.size, 50);
});
