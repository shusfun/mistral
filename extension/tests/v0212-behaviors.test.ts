import { test } from "node:test";
import assert from "node:assert/strict";
import {
  lookupManagerBatch,
  mapManagerErrorCode,
  streamManagerTranslate,
  type StreamEvent,
} from "../src/manager-client";
import {
  createActiveTabTracker,
  createCapabilitiesCache,
  createReloadGuard,
  createTabEventForwarder,
  createTabStreamRegistry,
} from "../src/manager-gateway";
import {
  buildPageMemoryKey,
  classifyRuntimeContextError,
  dedupeAncestorRoots,
  isFatalPageError,
  remainingRetryDelayMs,
} from "../src/inpage/stream-policy";
import { newTrace } from "../src/trace";
import { BUNDLE_VERSION } from "../src/types";

test("v0.2.12: BUNDLE_VERSION provides safe test fallback without define", () => {
  assert.equal(typeof BUNDLE_VERSION, "string");
  assert.ok(BUNDLE_VERSION.length > 0);
});

test("v0.2.12: dedupeAncestorRoots skips nodes contained by another dirty root", () => {
  const grandparent = { id: "gp", contains: (o: any) => o === parent || o === child };
  const parent = { id: "p", contains: (o: any) => o === child };
  const child = { id: "c", contains: () => false };
  const sibling = { id: "s", contains: () => false };

  const out = dedupeAncestorRoots([child, grandparent, parent, sibling, sibling]);
  assert.deepEqual(
    out.map((x) => x.id),
    ["gp", "s"],
  );
});

test("v0.2.12: retryNotBefore remaining delay never allows 0ms short-circuit during backoff", () => {
  assert.equal(remainingRetryDelayMs(1000, 1350), 350);
  assert.equal(remainingRetryDelayMs(1200, 1350), 150);
  assert.equal(remainingRetryDelayMs(1350, 1350), 0);
  assert.equal(remainingRetryDelayMs(2000, 1350), 0);
});

test("v0.2.12: classifyRuntimeContextError distinguishes reloaded vs transient disconnect", () => {
  assert.equal(
    classifyRuntimeContextError(new Error("Extension context invalidated."), true, false),
    "EXTENSION_RELOADED",
  );
  assert.equal(
    classifyRuntimeContextError(new Error("Receiving end does not exist"), false, false),
    "EXTENSION_RELOADED",
  );
  assert.equal(
    classifyRuntimeContextError(new Error("Receiving end does not exist"), true, true),
    "EXTENSION_RELOADED",
  );
  assert.equal(
    classifyRuntimeContextError(new Error("Receiving end does not exist"), true, false),
    "EXTENSION_DISCONNECTED",
  );
  assert.equal(
    classifyRuntimeContextError(new Error("TIMEOUT"), true, false),
    null,
  );
});

test("v0.2.12: isFatalPageError excludes transient per-batch lookup errors", () => {
  assert.equal(isFatalPageError("MANAGER_OFFLINE"), true);
  assert.equal(isFatalPageError("MANAGER_UNPAIRED"), true);
  assert.equal(isFatalPageError("MANAGER_UPDATING"), true);
  assert.equal(isFatalPageError("EXTENSION_RELOADED"), true);
  assert.equal(isFatalPageError("TIMEOUT"), false);
  assert.equal(isFatalPageError("LOCAL_HTTP_500"), false);
  assert.equal(isFatalPageError("LOCAL_HTTP_502"), false);
  assert.equal(isFatalPageError("STREAM_INTERRUPTED"), false);
});

test("v0.2.12: buildPageMemoryKey isolates sourceLang, targetLang, and routeKey", () => {
  const k1 = buildPageMemoryKey({
    sourceLang: "en",
    targetLang: "zh-CN",
    routeKey: "local-first|m1",
    source: "Hello world",
  });
  const k2 = buildPageMemoryKey({
    sourceLang: "en",
    targetLang: "zh-CN",
    routeKey: "cloud-only|m2",
    source: "Hello world",
  });
  const k3 = buildPageMemoryKey({
    sourceLang: "ja",
    targetLang: "zh-CN",
    routeKey: "local-first|m1",
    source: "Hello world",
  });
  const k4 = buildPageMemoryKey({
    sourceLang: "en",
    targetLang: "en",
    routeKey: "local-first|m1",
    source: "Hello world",
  });
  assert.notEqual(k1, k2);
  assert.notEqual(k1, k3);
  assert.notEqual(k1, k4);
});

test("v0.2.12: capabilities cache singleflights concurrent calls and backs off 5s on failure", async () => {
  let clock = 1000;
  let calls = 0;
  let shouldFail = true;
  const defaults = () => ({ max_segments: 256, max_segment_chars: 8000, max_total_chars: 64000 });

  const cache = createCapabilitiesCache({
    now: () => clock,
    ttlMs: 60_000,
    failBackoffMs: 5_000,
    defaultLimits: defaults,
    fetcher: async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 15));
      if (shouldFail) {
        return { limits: defaults(), ok: false };
      }
      return {
        limits: { max_segments: 128, max_segment_chars: 4000, max_total_chars: 32000 },
        ok: true,
      };
    },
  });

  // Concurrent calls share a single in-flight fetch.
  const [r1, r2] = await Promise.all([
    cache.get("http://127.0.0.1:19820", "tok"),
    cache.get("http://127.0.0.1:19820", "tok"),
  ]);
  assert.equal(calls, 1);
  assert.equal(r1.max_segments, 256);
  assert.equal(r2.max_segments, 256);

  // Within 5s failure backoff window, returns fallback without hitting backend.
  clock += 3000;
  await cache.get("http://127.0.0.1:19820", "tok");
  assert.equal(calls, 1);

  // After 5s (not 60s!), retries and caches real success for 60s.
  shouldFail = false;
  clock += 2500;
  const recovered = await cache.get("http://127.0.0.1:19820", "tok");
  assert.equal(calls, 2);
  assert.equal(recovered.max_segments, 128);

  clock += 30_000;
  const cachedOk = await cache.get("http://127.0.0.1:19820", "tok");
  assert.equal(calls, 2);
  assert.equal(cachedOk.max_segments, 128);

  // Invalidate allows immediate re-fetch.
  cache.invalidate();
  await cache.get("http://127.0.0.1:19820", "tok");
  assert.equal(calls, 3);
});

test("v0.2.12: reload guard blocks reload during LOOKUP and quiet window, notifies tabs before reload", async () => {
  let clock = 0;
  const events: string[] = [];
  let notifiedTabs: number[] = [];
  let scheduledCb: (() => void) | undefined;

  const fireScheduled = () => {
    const fn = scheduledCb;
    assert.ok(fn, "quiet-window timer must be scheduled");
    fn();
  };

  const guard = createReloadGuard({
    idleQuietMs: 15_000,
    now: () => clock,
    setTimer: (fn) => {
      scheduledCb = fn;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => {
      scheduledCb = undefined;
    },
    onBeforeReload: async (tabs) => {
      notifiedTabs = tabs;
      events.push("notify");
    },
    onReload: () => {
      events.push("reload");
    },
  });

  // Start LOOKUP on tab 42 and request reload mid-flight.
  guard.beginRequest(42);
  guard.requestReload();
  assert.deepEqual(events, []);

  // LOOKUP finishes at t=100; quiet window prevents immediate reload before STREAM starts!
  clock = 100;
  guard.endRequest(42);
  assert.deepEqual(events, []);
  assert.equal(guard.snapshot().reloadPending, true);
  assert.ok(scheduledCb, "quiet-window timer must be scheduled");

  // New STREAM starts at t=500 before quiet window expires -> timer cleared.
  clock = 500;
  guard.beginRequest(42);
  assert.equal(scheduledCb, undefined);
  guard.endRequest(42);
  assert.deepEqual(events, []);
  assert.ok(scheduledCb);

  // Quiet window elapses -> notifies tab 42 then reloads.
  clock = 500 + 15_000;
  fireScheduled();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(notifiedTabs, [42]);
  assert.deepEqual(events, ["notify", "reload"]);
});

test("v0.2.12: tab event forwarder aborts upstream stream when tab disappears or delivery fails", async () => {
  let aborted = 0;
  const forwarder = createTabEventForwarder<StreamEvent>({
    maxConsecutiveFailures: 2,
    onAbortUpstream: () => {
      aborted++;
    },
    sendToTab: async () => {
      throw new Error("No tab with id: 99.");
    },
  });

  await forwarder.send({ type: "segment", index: 0, translation: "甲" });
  assert.equal(aborted, 1);
  assert.equal(forwarder.isAborted(), true);

  // Subsequent events are skipped without throwing or double-aborting.
  await forwarder.send({ type: "segment", index: 1, translation: "乙" });
  assert.equal(aborted, 1);
});

test("v0.2.12: lookupManagerBatch enforces hard timeout and maps to TIMEOUT", async () => {
  const hangingFetch = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    })) as typeof fetch;

  await assert.rejects(
    lookupManagerBatch(
      "http://127.0.0.1:19820",
      "tok",
      {
        items: [{ source: "hi", source_lang: "en", target_lang: "zh-CN", domain: "https://a.com" }],
      },
      newTrace(),
      hangingFetch,
      { timeoutMs: 40, maxWaitMs: 0 },
    ),
    (err: unknown) => err instanceof Error && err.message === "TIMEOUT",
  );
});

test("v0.2.12: streamManagerTranslate enforces connect timeout, idle watchdog, and heartbeat resets", async () => {
  const hangConnect = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    })) as typeof fetch;

  await assert.rejects(
    streamManagerTranslate(
      "http://127.0.0.1:19820",
      "tok",
      {
        segments: [{ index: 0, source: "a", priority: 0 }],
        source_lang: "en",
        target_lang: "zh-CN",
        domain: "https://a.com",
      },
      newTrace(),
      new AbortController().signal,
      () => {},
      hangConnect,
      { connectTimeoutMs: 40, idleTimeoutMs: 100, maxWaitMs: 0 },
    ),
    (err: unknown) => err instanceof Error && err.message === "TIMEOUT",
  );

  // Idle watchdog resets on heartbeat frames and completes cleanly.
  const enc = new TextEncoder();
  const heartbeatFetch = (async () => {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await new Promise((r) => setTimeout(r, 35));
        controller.enqueue(enc.encode('{"type":"ping"}\n'));
        await new Promise((r) => setTimeout(r, 35));
        controller.enqueue(enc.encode('{"type":"segment","index":0,"translation":"好"}\n'));
        controller.enqueue(enc.encode('{"type":"done","completed":1,"failed":0}\n'));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "application/x-ndjson" },
    });
  }) as typeof fetch;

  const events: StreamEvent[] = [];
  await streamManagerTranslate(
    "http://127.0.0.1:19820",
    "tok",
    {
      segments: [{ index: 0, source: "ok", priority: 0 }],
      source_lang: "en",
      target_lang: "zh-CN",
      domain: "https://a.com",
    },
    newTrace(),
    new AbortController().signal,
    (ev) => events.push(ev),
    heartbeatFetch,
    { connectTimeoutMs: 200, idleTimeoutMs: 70 },
  );
  assert.equal(events.length, 2);
  assert.equal(events[0].type, "segment");
  assert.equal(events[1].type, "done");
});

test("v0.2.12: heartbeat 401 maps to MANAGER_UNPAIRED while generic 401/403 do not", () => {
  assert.equal(mapManagerErrorCode(401, undefined, { isHeartbeat: true }), "MANAGER_UNPAIRED");
  assert.equal(mapManagerErrorCode(403, undefined, { isHeartbeat: true }), "LOCAL_HTTP_403");
  assert.equal(mapManagerErrorCode(401, undefined), "LOCAL_HTTP_401");
  assert.equal(mapManagerErrorCode(403, undefined), "LOCAL_HTTP_403");
});

test("v0.2.12: tabStreamRegistry broadcasts REPRIORITIZE across split batch streams with remapped indices", () => {
  const reg = createTabStreamRegistry();
  reg.register(7, "logical-1", "logical-1", new Map([[0, 0], [1, 1]]));
  reg.register(7, "logical-1", "logical-1-1", new Map([[2, 0], [3, 1]]));

  const targets = reg.resolveTargets(7, "logical-1", [
    { index: 1, priority: 0 },
    { index: 3, priority: 0 },
  ]);
  assert.deepEqual(targets, [
    { batchStreamId: "logical-1", updates: [{ index: 1, priority: 0 }] },
    { batchStreamId: "logical-1-1", updates: [{ index: 1, priority: 0 }] },
  ]);
  reg.unregister(7, "logical-1");
  assert.deepEqual(reg.getTabStreamIds(7), []);
});

test("v0.2.12: activeTabTracker awaits initial refresh before answering isTabActive", async () => {
  let resolveQuery!: (rows: { windowId?: number; id?: number }[]) => void;
  const tracker = createActiveTabTracker(
    () =>
      new Promise((resolve) => {
        resolveQuery = resolve;
      }),
  );

  const checkPromise = tracker.isTabActive(100);
  resolveQuery([{ windowId: 1, id: 200 }]);
  assert.equal(await checkPromise, false);
  assert.equal(await tracker.isTabActive(200), true);
});
