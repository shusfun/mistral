import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  fetchManagerCapabilities,
  mapManagerErrorCode,
} from "../src/manager-client";
import { resolvePageError, shortErrorTitle } from "../src/inpage/errors-lite";
import { MODEL_WINDOW, pickModelWindow } from "../src/inpage/stream-policy";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");
const readSrc = (rel: string) => fs.readFileSync(path.join(SRC_DIR, rel), "utf8");

test("v0.2.12 [P0]: EXTENSION_RELOADED maps context invalidation errors and exposes reload action", () => {
  const invalidatedZh = resolvePageError(
    "Extension context invalidated.",
    "zh-CN",
  );
  assert.equal(invalidatedZh.code, "EXTENSION_RELOADED");
  assert.equal(
    invalidatedZh.message,
    "扩展已更新，请刷新当前页面以恢复翻译",
  );
  assert.equal(invalidatedZh.action?.kind, "reload-page");

  const receivingEn = resolvePageError(
    "Could not establish connection. Receiving end does not exist.",
    "en",
  );
  assert.equal(receivingEn.code, "EXTENSION_RELOADED");
  assert.equal(
    receivingEn.message,
    "Extension updated. Refresh this page to continue translating.",
  );
  assert.equal(receivingEn.action?.kind, "reload-page");

  assert.equal(shortErrorTitle("EXTENSION_RELOADED", "zh-CN"), "扩展已更新");
  assert.equal(shortErrorTitle("EXTENSION_RELOADED", "en"), "Extension updated");
});

test("v0.2.12 [P1]: mapManagerErrorCode only clears pairing on invalid_token or heartbeat 401", () => {
  assert.equal(mapManagerErrorCode(401, "invalid_token"), "MANAGER_UNPAIRED");
  assert.equal(mapManagerErrorCode(401, undefined), "LOCAL_HTTP_401");
  assert.equal(mapManagerErrorCode(403, undefined), "LOCAL_HTTP_403");
  assert.equal(mapManagerErrorCode(403, "origin_rejected"), "origin_rejected");
});

test("v0.2.12 [P0]: fetchManagerCapabilities flags failure instead of posing as cacheable success", async () => {
  const failingFetch = (async () =>
    new Response(JSON.stringify({ error: { code: "internal_error" } }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

  const failed = await fetchManagerCapabilities(
    "http://127.0.0.1:19820",
    "tok",
    failingFetch,
  );
  assert.equal((failed as { ok?: boolean }).ok, false);

  // Lightweight O(1) response with only { limits } (no engine/features) succeeds.
  const okFetch = (async () =>
    new Response(
      JSON.stringify({
        limits: {
          max_segments: 128,
          max_segment_chars: 4000,
          max_total_chars: 32000,
        },
        features: {},
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;

  const ok = await fetchManagerCapabilities(
    "http://127.0.0.1:19820",
    "tok",
    okFetch,
  );
  assert.equal((ok as { ok?: boolean }).ok, true);
  assert.equal(ok.limits.max_segments, 128);
});

test("v0.2.12 [P1]: pickModelWindow reserves fast-lane slots for viewport priority=0 when MODEL_WINDOW is full", () => {
  const visibleItems = Array.from({ length: 10 }, (_, i) => ({
    id: `v-${i}`,
    p: 0,
  }));
  const offscreenItems = Array.from({ length: 10 }, (_, i) => ({
    id: `o-${i}`,
    p: 2,
  }));
  const { picked } = pickModelWindow({
    queue: [...offscreenItems, ...visibleItems],
    queuedCount: MODEL_WINDOW,
    getPriority: (u) => u.p,
    isConnected: () => true,
    windowSize: MODEL_WINDOW,
  });
  assert.ok(picked.length >= 4 && picked.length <= 6, `got ${picked.length}`);
  assert.ok(picked.every((x) => x.p === 0));

  const offscreenOnly = pickModelWindow({
    queue: offscreenItems,
    queuedCount: MODEL_WINDOW,
    getPriority: (u) => u.p,
    isConnected: () => true,
    windowSize: MODEL_WINDOW,
  });
  assert.equal(offscreenOnly.picked.length, 0);
});

test("v0.2.12 [P0]: background reload guard tracks inFlightRequests and idle quiet window instead of activeStreams === 0", () => {
  const bg = readSrc("background.ts");
  assert.match(bg, /lookupGate/);
  assert.match(bg, /reloadGuard/);
  assert.doesNotMatch(bg, /if\s*\(\s*activeStreams\s*===\s*0\s*\)\s*\{\s*reloadPending\s*=\s*false;\s*chrome\.runtime\.reload\(\)/);
});

test("v0.2.12 [P0]: content drainDirtyRoots deduplicates ancestors and avoids synchronous per-root kick()", () => {
  const content = readSrc("content.ts");
  assert.match(content, /dedupeAncestorRoots/);
  assert.match(content, /retryNotBefore/);
  assert.match(content, /isFatalPageError|FATAL_PAGE_ERRORS/);
  assert.match(content, /textPartsByNode/);
  assert.match(content, /buildPageMemoryKey/);
  assert.match(content, /inFlightBySource/);
  assert.match(content, /IntersectionObserver/);
  assert.doesNotMatch(
    content,
    /if\s*\(\s*pendingUnits\.size\s*>\s*0\s*\)\s*kick\(\);\s*else\s*complete\(\);/,
  );
});

test("v0.2.12 [P1]: background forwards real stream terminal states instead of hardcoding failed:0", () => {
  const bg = readSrc("background.ts");
  assert.doesNotMatch(
    bg,
    /emitToTab\(\{\s*type:\s*"done",\s*completed:\s*rawSegments\.length,\s*failed:\s*0\s*\}\)/,
  );
});
