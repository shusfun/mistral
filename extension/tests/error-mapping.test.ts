import { test } from "node:test";
import assert from "node:assert/strict";
import { streamManagerTranslate, requestManagerPairing, type StreamEvent } from "../src/manager-client";
import { resolvePageError } from "../src/inpage/errors-lite";
import { newTrace } from "../src/trace";

test("E-04: 403 origin_rejected is not swallowed as MANAGER_UNPAIRED", async () => {
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ error: { code: "origin_rejected" } }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

  await assert.rejects(
    requestManagerPairing("http://127.0.0.1:19852", "ext-id", "0.2.2", fetchImpl),
    (err: unknown) => err instanceof Error && err.message === "origin_rejected",
  );
});

test("E-04: stream segment ev.error is mapped through business error code mapper", async () => {
  const ndjson =
    [
      { type: "segment", index: 0, error: "cloud_key_required" },
      { type: "segment", index: 1, error: "install_engine_and_model_first" },
      { type: "segment", index: 2, error: "invalid_token" },
      { type: "done", completed: 0, failed: 3 },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n";

  const fetchImpl = (async () =>
    new Response(ndjson, {
      status: 200,
      headers: { "Content-Type": "application/x-ndjson" },
    })) as typeof fetch;

  const events: StreamEvent[] = [];
  await streamManagerTranslate(
    "http://127.0.0.1:19852",
    "tok",
    {
      segments: [
        { index: 0, source: "a", priority: 0 },
        { index: 1, source: "b", priority: 0 },
        { index: 2, source: "c", priority: 0 },
      ],
      source_lang: "en",
      target_lang: "zh-CN",
      domain: "https://example.com",
    },
    newTrace(),
    new AbortController().signal,
    (ev) => events.push(ev),
    fetchImpl,
  );

  const segs = events.filter((e): e is Extract<StreamEvent, { type: "segment" }> => e.type === "segment");
  assert.equal(segs[0].error, "KEY_REQUIRED");
  assert.equal(segs[1].error, "LOCAL_MODEL_NOT_INSTALLED");
  assert.equal(segs[2].error, "MANAGER_UNPAIRED");
});

test("E-04 / C1: errors-lite covers all C1 translation, route, limit and http_xxx codes", () => {
  const codes = [
    "cloud_key_required",
    "cloud_auth_rejected",
    "deepl_key_required",
    "deepl_auth_rejected",
    "route_unavailable",
    "no_available_route",
    "translation_failed",
    "deployment_unknown",
    "engine_exited",
    "engine_inference_failed",
    "runtime_stopped",
    "runtime_cooldown",
    "local_route_disabled",
    "deepl_unsupported_lang",
    "channel_not_found",
    "translation_input_empty",
    "translation_too_many_segments",
    "translation_segment_too_long",
    "translation_total_too_long",
    "invalid_stream_id",
    "invalid_translation",
    "pairing_not_found",
    "invalid_params",
    "origin_rejected",
    "http_429",
    "http_502",
  ];
  for (const code of codes) {
    const zh = resolvePageError(code, "zh-CN");
    const en = resolvePageError(code, "en");
    assert.notEqual(zh.message, "翻译未能完成。", `missing zh message for ${code}`);
    assert.notEqual(en.message, "Translation did not complete.", `missing en message for ${code}`);
  }
});
