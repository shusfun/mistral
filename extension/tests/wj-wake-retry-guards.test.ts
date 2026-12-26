import { test } from "node:test";
import assert from "node:assert/strict";
import {
  WAKE_REFUSED_MAX_MS,
  lookupManagerBatch,
  sendManagerHeartbeat,
  streamManagerTranslate,
  type StreamEvent,
} from "../src/manager-client";
import { newTrace } from "../src/trace";

const SAMPLE_ITEM = {
  source: "Hello",
  source_lang: "en",
  target_lang: "zh-CN",
  domain: "https://example.com",
};

test("guard 1: 503 runtime_stopped fails immediately on 1 fetch with LOCAL_RUNTIME_STOPPED", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return new Response(JSON.stringify({ error: { code: "runtime_stopped" } }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  await assert.rejects(
    lookupManagerBatch(
      "http://127.0.0.1:19820",
      "tok",
      { items: [SAMPLE_ITEM] },
      newTrace(),
      fetchImpl,
      { maxWaitMs: 90_000 },
    ),
    (err: unknown) => err instanceof Error && err.message === "LOCAL_RUNTIME_STOPPED",
  );
  assert.equal(calls, 1);
});

test("guard 2: aborted external signal throws CANCELLED without retrying", async () => {
  let calls = 0;
  const ac = new AbortController();
  const fetchImpl = (async () => {
    calls++;
    ac.abort();
    return new Response(JSON.stringify({ error: { code: "waking" } }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  await assert.rejects(
    lookupManagerBatch(
      "http://127.0.0.1:19820",
      "tok",
      { items: [SAMPLE_ITEM] },
      newTrace(),
      fetchImpl,
      { signal: ac.signal, maxWaitMs: 90_000 },
    ),
    (err: unknown) => err instanceof Error && err.message === "CANCELLED",
  );
  assert.equal(calls, 1);
});

test("guard 3: streamManagerTranslate does not retry after 200 headers when reading body fails", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("STREAM_BROKEN"));
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "application/x-ndjson" },
    });
  }) as typeof fetch;

  const events: StreamEvent[] = [];
  await assert.rejects(
    streamManagerTranslate(
      "http://127.0.0.1:19820",
      "tok",
      {
        segments: [{ index: 0, source: "Hello", priority: 0 }],
        source_lang: "en",
        target_lang: "zh-CN",
        domain: "https://example.com",
      },
      newTrace(),
      new AbortController().signal,
      (ev) => events.push(ev),
      fetchImpl,
      { maxWaitMs: 90_000 },
    ),
    (err: unknown) => err instanceof Error && err.message === "STREAM_BROKEN",
  );
  assert.equal(calls, 1);
});

test("guard 4: 503 runtime_cooldown with last_failure.category=out_of_memory throws ENGINE_OUT_OF_MEMORY", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return new Response(
      JSON.stringify({
        error: {
          code: "runtime_cooldown",
          retry_after_seconds: 15,
          last_failure: { category: "out_of_memory" },
        },
      }),
      { status: 503, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  await assert.rejects(
    lookupManagerBatch(
      "http://127.0.0.1:19820",
      "tok",
      { items: [SAMPLE_ITEM] },
      newTrace(),
      fetchImpl,
      { maxWaitMs: 90_000 },
    ),
    (err: unknown) => err instanceof Error && err.message === "ENGINE_OUT_OF_MEMORY",
  );
  assert.equal(calls, 1);
});

test("guard 5: heartbeat with maxWaitMs=0 tries heartbeat endpoint only once on connection refused", async () => {
  let heartbeatCalls = 0;
  const fetchImpl = (async (url: string | URL | Request) => {
    if (String(url).includes("/api/v1/extension/heartbeat")) {
      heartbeatCalls++;
    }
    throw new TypeError("fetch failed: ECONNREFUSED");
  }) as typeof fetch;

  await assert.rejects(
    sendManagerHeartbeat(
      "http://127.0.0.1:19820",
      "tok",
      "0.2.12",
      fetchImpl,
      { maxWaitMs: 0 },
    ),
    (err: unknown) => err instanceof Error && err.message === "MANAGER_OFFLINE",
  );
  assert.equal(heartbeatCalls, 1);
});

test("guard 6: text/plain 503 fatal wake error throws MANAGER_WAKE_FAILED after 1 attempt", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return new Response(
      "唤醒服务 plugin.mistral/infer 失败: 子进程启动超时，请检查日志",
      { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } },
    );
  }) as typeof fetch;

  await assert.rejects(
    lookupManagerBatch(
      "http://127.0.0.1:19820",
      "tok",
      { items: [SAMPLE_ITEM] },
      newTrace(),
      fetchImpl,
      { maxWaitMs: 90_000 },
    ),
    (err: unknown) => err instanceof Error && err.message === "MANAGER_WAKE_FAILED",
  );
  assert.equal(calls, 1);
});

test("guard 7: text/plain 503 rate-limit parses retry delay (2500ms) and retries to success", async () => {
  let calls = 0;
  let fakeNow = 0;
  const sleeps: number[] = [];
  const fetchImpl = (async () => {
    calls++;
    if (calls === 1) {
      return new Response("唤醒过于频繁，请 2.5 秒后重试", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    return new Response(
      JSON.stringify({
        translations: ["重试成功"],
        sources: ["local"],
        hits: 1,
        runtime_state: "running",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const res = await lookupManagerBatch(
    "http://127.0.0.1:19820",
    "tok",
    { items: [SAMPLE_ITEM] },
    newTrace(),
    fetchImpl,
    {
      now: () => fakeNow,
      sleep: async (ms) => {
        sleeps.push(ms);
        fakeNow += ms;
      },
    },
  );
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [2500]);
  assert.equal(res.translations[0], "重试成功");
});

test("guard 8: persistent connection refused caps elapsed time at 10000ms and throws MANAGER_OFFLINE", async () => {
  let lookupCalls = 0;
  let fakeNow = 0;
  const fetchImpl = (async (url: string | URL | Request) => {
    if (String(url).includes("/api/v1/translate/lookup")) {
      lookupCalls++;
    }
    throw new TypeError("fetch failed: ECONNREFUSED");
  }) as typeof fetch;

  await assert.rejects(
    lookupManagerBatch(
      "http://127.0.0.1:19820",
      "tok",
      { items: [SAMPLE_ITEM] },
      newTrace(),
      fetchImpl,
      {
        maxWaitMs: 90_000,
        now: () => fakeNow,
        sleep: async (ms) => {
          fakeNow += ms;
        },
      },
    ),
    (err: unknown) => err instanceof Error && err.message === "MANAGER_OFFLINE",
  );
  assert.ok(lookupCalls >= 2);
  assert.ok(
    fakeNow <= WAKE_REFUSED_MAX_MS,
    `expected elapsed <= ${WAKE_REFUSED_MAX_MS}ms, got ${fakeNow}ms`,
  );
  assert.equal(WAKE_REFUSED_MAX_MS, 10_000);
});

test("guard 9: first attempt TIMEOUT with healthy /healthz fails immediately without retrying", async () => {
  let lookupCalls = 0;
  let healthCalls = 0;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith("/healthz")) {
      healthCalls++;
      return new Response(
        JSON.stringify({ ok: true, service: "mistral", version: "0.2.12" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    lookupCalls++;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    });
  }) as typeof fetch;

  await assert.rejects(
    lookupManagerBatch(
      "http://127.0.0.1:19820",
      "tok",
      { items: [SAMPLE_ITEM] },
      newTrace(),
      fetchImpl,
      { timeoutMs: 30, maxWaitMs: 90_000 },
    ),
    (err: unknown) => err instanceof Error && err.message === "TIMEOUT",
  );
  assert.equal(lookupCalls, 1);
  assert.equal(healthCalls, 1);
});
