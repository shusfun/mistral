import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  lookupManagerBatch,
  pollManagerPairing,
  probeManagerHealth,
  requestManagerPairing,
  streamManagerTranslate,
  updateManagerStreamPriority,
  type StreamEvent,
} from "../src/manager-client";
import { newTrace } from "../src/trace";

test("manager-client handles pairing, batch lookup, NDJSON streaming, and offline/updating states", async () => {
  let updating = false;
  let approvedToken = "";
  const seenTraces: string[] = [];

  const server = http.createServer(async (req, res) => {
    const trace = String(req.headers["traceparent"] || "");
    if (trace) seenTraces.push(trace);

    if (req.url === "/healthz") {
      res.writeHead(updating ? 503 : 200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: !updating,
          service: "mistral",
          version: "0.2.0",
          extension_version: "0.2.0-abcdef123456",
          instance: "inst-1",
        }),
      );
      return;
    }

    if (req.url === "/api/v1/extension/pair/request" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          request_id: "req-1",
          code: "482910",
          status: "pending",
        }),
      );
      return;
    }

    if (req.url?.startsWith("/api/v1/extension/pair/poll")) {
      approvedToken = "ext-tok-secret";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "approved",
          token: approvedToken,
          extension_version: "0.2.0-abcdef123456",
        }),
      );
      return;
    }

    if (req.headers.authorization !== `Bearer ${approvedToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "invalid_token" } }));
      return;
    }

    if (req.url === "/api/v1/translate/lookup" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          translations: ["缓存译文", null],
          sources: ["local-cache", "miss"],
          hits: 1,
          runtime_state: "loading",
          extension_version: "0.2.0-abcdef123456",
        }),
      );
      return;
    }

    if (req.url === "/api/v1/translate/stream" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(
        JSON.stringify({
          type: "stage",
          state: "loading",
          stage: "loading_weights",
        }) + "\n",
      );
      await new Promise((r) => setTimeout(r, 15));
      res.write(
        JSON.stringify({
          type: "segment",
          index: 1,
          translation: "流式译文段一",
          channel: "cloud",
        }) + "\n",
      );
      res.end(
        JSON.stringify({ type: "done", completed: 1, failed: 0 }) + "\n",
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Updating state maps cleanly to MANAGER_UPDATING (not generic failure)
    updating = true;
    const hUpdating = await probeManagerHealth(baseUrl);
    assert.equal(hUpdating.reachable, true);
    assert.equal(hUpdating.ok, false);
    updating = false;

    // 2. Unpaired lookup throws MANAGER_UNPAIRED
    const trace = newTrace();
    await assert.rejects(
      lookupManagerBatch(
        baseUrl,
        "wrong-token",
        {
          items: [
            {
              source: "Hello",
              source_lang: "en",
              target_lang: "zh-CN",
              domain: "https://a.com",
            },
          ],
        },
        trace,
      ),
      /MANAGER_UNPAIRED/,
    );

    // 3. Pairing flow issues dedicated token
    const started = await requestManagerPairing(baseUrl, "ext-id", "0.2.0");
    assert.equal(started.code, "482910");
    const polled = await pollManagerPairing(baseUrl, started.requestId);
    assert.equal(polled.status, "approved");
    assert.equal(polled.token, "ext-tok-secret");

    // 4. Batch lookup returns hit + runtime_state loading
    const lookupRes = await lookupManagerBatch(
      baseUrl,
      polled.token!,
      {
        items: [
          {
            source: "Cached",
            source_lang: "en",
            target_lang: "zh-CN",
            domain: "https://a.com",
          },
          {
            source: "Uncached",
            source_lang: "en",
            target_lang: "zh-CN",
            domain: "https://a.com",
          },
        ],
      },
      trace,
    );
    assert.equal(lookupRes.hits, 1);
    assert.equal(lookupRes.runtime_state, "loading");

    // 5. NDJSON streaming emits stage, segment, and done events in order
    const events: StreamEvent[] = [];
    await streamManagerTranslate(
      baseUrl,
      polled.token!,
      {
        segments: [{ index: 1, source: "Uncached", priority: 0 }],
        source_lang: "en",
        target_lang: "zh-CN",
        domain: "https://a.com",
      },
      trace,
      new AbortController().signal,
      (ev) => events.push(ev),
    );
    assert.equal(events.length, 3);
    assert.equal(events[0].type, "stage");
    assert.equal(events[1].type, "segment");
    if (events[1].type === "segment") {
      assert.equal(events[1].translation, "流式译文段一");
      assert.equal(events[1].channel, "cloud");
    }
    assert.equal(events[2].type, "done");
    assert.ok(seenTraces.every((tp) => tp.includes(trace.traceId)));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 6. Offline manager maps to MANAGER_OFFLINE (maxWaitMs: 0 skips 90s wake backoff in unit test)
  await assert.rejects(
    lookupManagerBatch(
      baseUrl,
      "ext-tok-secret",
      {
        items: [
          {
            source: "Offline",
            source_lang: "en",
            target_lang: "zh-CN",
            domain: "https://a.com",
          },
        ],
      },
      newTrace(),
      fetch,
      { maxWaitMs: 0 },
    ),
    /MANAGER_OFFLINE/,
  );
});

test("manager-client sends queued segment priority updates for a stream", async () => {
  const calls: { url: string; auth: string | null; body: unknown }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      auth: new Headers(init?.headers).get("Authorization"),
      body: JSON.parse(String(init?.body)),
    });
    return new Response(JSON.stringify({ updated: 1 }), { status: 200 });
  }) as typeof fetch;
  await updateManagerStreamPriority(
    "http://127.0.0.1:19820",
    "ext-token",
    "stream-1",
    [{ index: 4, priority: 0 }],
    newTrace(),
    fetchImpl,
  );
  assert.deepEqual(calls, [
    {
      url: "http://127.0.0.1:19820/api/v1/translate/priority",
      auth: "Bearer ext-token",
      body: { stream_id: "stream-1", updates: [{ index: 4, priority: 0 }] },
    },
  ]);
  await assert.rejects(
    updateManagerStreamPriority(
      "http://127.0.0.1:19820",
      "",
      "stream-1",
      [{ index: 4, priority: 0 }],
      newTrace(),
      fetchImpl,
    ),
    /MANAGER_UNPAIRED/,
  );
});
