import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchManagerCapabilities } from "../src/manager-show";
import { DEFAULT_TRANSLATION_LIMITS } from "../src/segments";
import * as managerStatus from "../src/options-app/manager-status";

test("WJ-E6: fetchManagerCapabilities uses POST with JSON {} body", async () => {
  let seenUrl = "";
  let seenMethod = "";
  let seenHeaders: Record<string, string> = {};
  let seenBody: unknown;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seenUrl = String(input);
    seenMethod = String(init?.method || "");
    seenHeaders = Object.fromEntries(new Headers(init?.headers).entries());
    seenBody = init?.body;
    return new Response(
      JSON.stringify({
        features: {},
        limits: {
          max_segments: 64,
          max_segment_chars: 2000,
          max_total_chars: 16000,
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const res = await fetchManagerCapabilities(
    "http://127.0.0.1:19820",
    "mst_testtoken",
    mockFetch,
  );
  assert.equal(seenUrl, "http://127.0.0.1:19820/api/v1/capabilities");
  assert.equal(seenMethod, "POST");
  assert.equal(seenHeaders["authorization"], "Bearer mst_testtoken");
  assert.equal(seenHeaders["content-type"], "application/json");
  assert.equal(seenBody, "{}");
  assert.equal(res.ok, true);
  assert.equal(res.limits.max_segments, 64);
});

test("WJ-E6: fetchManagerCapabilities 401 falls back to defaults and exposes status/errorCode", async () => {
  const unauthNoCode = (async () =>
    new Response(JSON.stringify({}), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

  const r1 = await fetchManagerCapabilities(
    "http://127.0.0.1:19820",
    "mst_testtoken",
    unauthNoCode,
  );
  assert.equal(r1.ok, false);
  assert.deepEqual(r1.limits, DEFAULT_TRANSLATION_LIMITS);
  assert.equal(r1.status, 401);
  assert.equal(r1.errorCode, "LOCAL_HTTP_401");

  const unauthWithCode = (async () =>
    new Response(JSON.stringify({ error: { code: "invalid_token" } }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

  const r2 = await fetchManagerCapabilities(
    "http://127.0.0.1:19820",
    "mst_testtoken",
    unauthWithCode,
  );
  assert.equal(r2.ok, false);
  assert.deepEqual(r2.limits, DEFAULT_TRANSLATION_LIMITS);
  assert.equal(r2.status, 401);
  assert.equal(r2.errorCode, "MANAGER_UNPAIRED");
});

test("WJ-E6: formatManagerVersion strips leading v/V prefix once", () => {
  const formatManagerVersion = (
    managerStatus as { formatManagerVersion?: (v: string) => string }
  ).formatManagerVersion;
  assert.equal(typeof formatManagerVersion, "function");
  assert.equal(formatManagerVersion!("v0.2.12"), "0.2.12");
  assert.equal(formatManagerVersion!("V0.2.12"), "0.2.12");
  assert.equal(formatManagerVersion!("0.2.12"), "0.2.12");
  assert.equal(formatManagerVersion!("  v0.2.12  "), "0.2.12");
  assert.equal(formatManagerVersion!("vv0.2.12"), "0.2.12");
  assert.equal(formatManagerVersion!(""), "");
});
