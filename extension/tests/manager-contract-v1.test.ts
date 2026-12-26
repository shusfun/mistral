import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  CLIENT_API_VERSION,
  checkApiCompatibility,
  normalizeRoutes,
  pairingRequestBody,
  probeManagerHealth,
  requestManagerPairing,
  sendManagerHeartbeat,
  streamManagerTranslate,
  type StreamEvent,
} from "../src/manager-client";
import {
  describeOrigin,
  displaySource,
  originFromLookupSource,
  originFromSegment,
} from "../src/inpage/origin";
import { newTrace } from "../src/trace";

async function withServer(
  handler: http.RequestListener,
  run: (base: string) => Promise<void>,
) {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as { port: number };
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const readBody = (req: http.IncomingMessage) =>
  new Promise<any>((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => resolve(raw ? JSON.parse(raw) : {}));
  });

test("pairing request identifies the browser extension client (contract v1 §2)", async () => {
  const body = pairingRequestBody("abcdefghijklmnopabcdefghijklmnop", "0.3.0");
  assert.equal(body.client_type, "browser_extension");
  assert.equal(body.client_id, "abcdefghijklmnopabcdefghijklmnop");
  assert.equal(body.extension_id, body.client_id);
  assert.equal(body.version, "0.3.0");
  assert.ok(body.client_label.length > 0);

  let seen: any;
  await withServer(
    async (req, res) => {
      seen = await readBody(req);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ request_id: "r1", code: "123456", status: "pending" }),
      );
    },
    async (base) => {
      const started = await requestManagerPairing(base, "extid", "0.3.0");
      assert.equal(started.code, "123456");
    },
  );
  assert.equal(seen.client_type, "browser_extension");
  assert.equal(seen.client_id, "extid");
});

test("api compatibility: missing or old manager api_version is incompatible", () => {
  assert.deepEqual(checkApiCompatibility(1, 1), { compatible: true });
  assert.deepEqual(checkApiCompatibility(undefined, undefined), {
    compatible: false,
    reason: "manager_too_old",
  });
  assert.deepEqual(checkApiCompatibility(0, 0), {
    compatible: false,
    reason: "manager_too_old",
  });
  assert.deepEqual(checkApiCompatibility(3, CLIENT_API_VERSION + 1), {
    compatible: false,
    reason: "extension_too_old",
  });
  assert.deepEqual(checkApiCompatibility("1", 1), {
    compatible: false,
    reason: "manager_too_old",
  });
});

test("healthz and heartbeat expose api versions and normalized routes", async () => {
  await withServer(
    (req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/healthz") {
        res.end(
          JSON.stringify({
            ok: true,
            service: "mistral",
            version: "0.3.0",
            api_version: 1,
            min_client_api_version: 1,
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          ok: true,
          manager_version: "0.3.0",
          extension_version: "0.3.0-x",
          api_version: 1,
          min_client_api_version: 1,
          routing: "local-first",
          default_target_lang: "zh-CN",
          cloud_configured: true,
          routes: [
            {
              id: "local",
              label: "本地模型",
              kind: "local",
              model: "hy",
              state: "ok",
            },
            {
              id: "ch_a1b2c3d4",
              label: "",
              kind: "llm",
              model: "m",
              state: "cooldown",
            },
            { label: "no id" },
            null,
          ],
        }),
      );
    },
    async (base) => {
      const health = await probeManagerHealth(base);
      assert.equal(health.apiVersion, 1);
      assert.equal(health.minClientApiVersion, 1);
      const hb = await sendManagerHeartbeat(base, "tok", "0.3.0");
      assert.equal(hb.api_version, 1);
      assert.deepEqual(
        hb.routes?.map((r) => [r.id, r.label, r.state]),
        [
          ["local", "本地模型", "ok"],
          ["ch_a1b2c3d4", "ch_a1b2c3d4", "cooldown"],
        ],
      );
    },
  );
  assert.deepEqual(normalizeRoutes(undefined), []);
});

test("stream segments carry route_id, model and cache_fallback provenance", async () => {
  const events: StreamEvent[] = [];
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.end(
        [
          {
            type: "segment",
            index: 0,
            translation: "甲",
            channel: "cache",
            source_kind: "cache_fallback",
          },
          {
            type: "segment",
            index: 1,
            translation: "乙",
            channel: "cloud",
            route_id: "ch_a1b2c3d4",
            model: "claude-haiku-5-5",
          },
          { type: "done", completed: 2, failed: 0 },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
      );
    },
    async (base) => {
      await streamManagerTranslate(
        base,
        "tok",
        {
          segments: [
            { index: 0, source: "a", priority: 0 },
            { index: 1, source: "b", priority: 1 },
          ],
          source_lang: "en",
          target_lang: "zh-CN",
          domain: "https://example.com",
        },
        newTrace(),
        new AbortController().signal,
        (ev) => events.push(ev),
      );
    },
  );
  const [fallback, cloud] = events.filter(
    (e) => e.type === "segment",
  ) as Extract<StreamEvent, { type: "segment" }>[];
  assert.equal(originFromSegment(fallback).kind, "cache_fallback");
  const routed = originFromSegment(cloud);
  assert.deepEqual(routed, {
    kind: "model",
    channel: "cloud",
    routeId: "ch_a1b2c3d4",
    routeLabel: undefined,
    model: "claude-haiku-5-5",
  });
  assert.equal(describeOrigin(routed, "zh-CN")?.detail, "claude-haiku-5-5");
});

test("origin mapping covers every cache provenance the manager reports", () => {
  const kinds = Object.fromEntries(
    [
      "local-cache",
      "cloud-cache",
      "cache_fallback",
      "user",
      "pack:p1",
      "term",
      "miss",
      "",
    ].map((s) => [s, originFromLookupSource(s).kind]),
  );
  assert.deepEqual(kinds, {
    "local-cache": "cache",
    "cloud-cache": "cache",
    cache_fallback: "cache_fallback",
    user: "revision",
    "pack:p1": "pack",
    term: "term",
    miss: "cache",
    "": "cache",
  });
  assert.equal(
    describeOrigin({ kind: "cache_fallback" }, "zh-CN")?.tone,
    "warning",
  );
  assert.equal(
    describeOrigin(originFromSegment({ channel: "local" }), "en")?.title,
    "Local model",
  );
  assert.equal(
    describeOrigin(
      originFromSegment({
        channel: "cloud",
        route_id: "ch_x",
        route_label: "Sub2API",
      }),
      "en",
    )?.title,
    "Sub2API",
  );
  assert.equal(
    displaySource("Read __QY0__the guide__QY1__  now"),
    "Read the guide now",
  );
});
