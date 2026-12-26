import { test } from "node:test";
import assert from "node:assert/strict";
import { lookupManagerBatch, probeManagerHealth, showManagerDesktopOrWeb } from "../src/manager-client";
import { newTrace } from "../src/trace";

test("lookupManagerBatch retries on 503 with waking notifications then succeeds", async () => {
  let calls = 0;
  const wakingEvents: { attempt: number; elapsedMs: number }[] = [];
  const sleeps: number[] = [];
  let fakeNow = 1000;

  const fetchImpl = (async () => {
    calls++;
    if (calls <= 2) {
      return new Response(JSON.stringify({ error: { code: "waking" } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        translations: ["你好"],
        sources: ["local"],
        hits: 1,
        runtime_state: "running",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const res = await lookupManagerBatch(
    "http://127.0.0.1:19820",
    "ext-tok",
    {
      items: [
        {
          source: "Hello",
          source_lang: "en",
          target_lang: "zh-CN",
          domain: "https://example.com",
        },
      ],
    },
    newTrace(),
    fetchImpl,
    {
      onWaking: (attempt, elapsedMs) => wakingEvents.push({ attempt, elapsedMs }),
      now: () => fakeNow,
      sleep: async (ms) => {
        sleeps.push(ms);
        fakeNow += ms;
      },
    },
  );

  assert.equal(calls, 3);
  assert.equal(res.hits, 1);
  assert.equal(res.translations[0], "你好");
  assert.equal(wakingEvents.length, 2);
  assert.equal(wakingEvents[0].attempt, 1);
  assert.equal(wakingEvents[1].attempt, 2);
  assert.equal(sleeps.length, 2);
  assert.ok(sleeps[1] >= sleeps[0]);
});

test("lookupManagerBatch retries on connection refused then succeeds", async () => {
  let calls = 0;
  let fakeNow = 0;
  const wakingAttempts: number[] = [];

  const fetchImpl = (async () => {
    calls++;
    if (calls === 1) {
      throw new TypeError("fetch failed: ECONNREFUSED");
    }
    return new Response(
      JSON.stringify({
        translations: ["世界"],
        sources: ["local"],
        hits: 1,
        runtime_state: "running",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const res = await lookupManagerBatch(
    "http://127.0.0.1:19820",
    "ext-tok",
    {
      items: [
        {
          source: "World",
          source_lang: "en",
          target_lang: "zh-CN",
          domain: "https://example.com",
        },
      ],
    },
    newTrace(),
    fetchImpl,
    {
      onWaking: (attempt) => wakingAttempts.push(attempt),
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms;
      },
    },
  );

  assert.equal(calls, 2);
  assert.deepEqual(wakingAttempts, [1]);
  assert.equal(res.translations[0], "世界");
});

test("lookupManagerBatch stops retrying after 90s wake timeout and throws MANAGER_OFFLINE", async () => {
  let calls = 0;
  let fakeNow = 0;
  const start = 0;

  const fetchImpl = (async () => {
    calls++;
    return new Response(JSON.stringify({ error: { code: "waking" } }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  await assert.rejects(
    lookupManagerBatch(
      "http://127.0.0.1:19820",
      "ext-tok",
      {
        items: [
          {
            source: "Timeout",
            source_lang: "en",
            target_lang: "zh-CN",
            domain: "https://example.com",
          },
        ],
      },
      newTrace(),
      fetchImpl,
      {
        now: () => fakeNow,
        sleep: async (ms) => {
          fakeNow += ms;
        },
      },
    ),
    /MANAGER_OFFLINE/,
  );

  assert.ok(calls >= 2);
  assert.ok(fakeNow - start >= 90_000, `elapsed=${fakeNow - start}ms should reach 90000ms`);
  assert.ok(fakeNow - start <= 90_000, `elapsed=${fakeNow - start}ms must not exceed 90000ms`);
});

test("lookupManagerBatch does not retry on 401 auth errors", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return new Response(JSON.stringify({ error: { code: "invalid_token" } }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  await assert.rejects(
    lookupManagerBatch(
      "http://127.0.0.1:19820",
      "bad-tok",
      {
        items: [
          {
            source: "Auth",
            source_lang: "en",
            target_lang: "zh-CN",
            domain: "https://example.com",
          },
        ],
      },
      newTrace(),
      fetchImpl,
      { maxWaitMs: 90_000 },
    ),
    /MANAGER_UNPAIRED/,
  );
  assert.equal(calls, 1);
});

test("lookupManagerBatch notifies waking when response headers are slow", async () => {
  const wakingEvents: number[] = [];
  const fetchImpl = (async () => {
    await new Promise((r) => setTimeout(r, 60));
    return new Response(
      JSON.stringify({
        translations: ["慢响应"],
        sources: ["local"],
        hits: 1,
        runtime_state: "running",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const res = await lookupManagerBatch(
    "http://127.0.0.1:19820",
    "ext-tok",
    {
      items: [
        {
          source: "Slow",
          source_lang: "en",
          target_lang: "zh-CN",
          domain: "https://example.com",
        },
      ],
    },
    newTrace(),
    fetchImpl,
    {
      wakingNoticeMs: 15,
      onWaking: (attempt) => wakingEvents.push(attempt),
    },
  );
  assert.equal(res.translations[0], "慢响应");
  assert.ok(wakingEvents.length >= 1, "expected slow-header waking notification");
});

test("showManagerDesktopOrWeb surfaces PLUGIN_MANAGED_UI on 409 without opening tab", async () => {
  const fetchImpl = (async (url: string | URL | Request) => {
    if (String(url).endsWith("/healthz")) {
      return new Response(
        JSON.stringify({ ok: true, service: "mistral", version: "0.2.0" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ error: { code: "plugin_managed_ui" } }),
      { status: 409, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  let tabCreated = false;
  const prevChrome = (globalThis as any).chrome;
  (globalThis as any).chrome = {
    tabs: {
      create: async () => {
        tabCreated = true;
      },
    },
  };
  try {
    const result = await showManagerDesktopOrWeb(
      "http://127.0.0.1:19820",
      "tok",
      "",
      fetchImpl,
    );
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, "plugin_managed_ui");
    assert.equal(tabCreated, false);
  } finally {
    if (prevChrome === undefined) {
      delete (globalThis as any).chrome;
    } else {
      (globalThis as any).chrome = prevChrome;
    }
  }

  const health = await probeManagerHealth("http://127.0.0.1:19820", fetchImpl, 90_000);
  assert.equal(health.ok, true);
});
