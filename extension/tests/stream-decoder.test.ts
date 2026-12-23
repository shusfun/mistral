import { test } from "node:test";
import assert from "node:assert/strict";
import { streamManagerTranslate, type StreamEvent } from "../src/manager-client";
import { newTrace } from "../src/trace";

function makeChunkedResponse(chunks: Uint8Array[], delayMs = 15): Response {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
        await new Promise((r) => setTimeout(r, delayMs));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "application/x-ndjson" },
  });
}

test("E-01: concurrent NDJSON streams decode split multi-byte UTF-8 independently", async () => {
  const enc = new TextEncoder();
  const payloadA =
    JSON.stringify({
      type: "segment",
      index: 0,
      translation: "你好世界，这是并发流甲的中文译文。",
      channel: "cloud",
    }) + "\n";
  const payloadB =
    JSON.stringify({
      type: "segment",
      index: 0,
      translation: "早上好朋友，这是并发流乙的测试内容。",
      channel: "local",
    }) + "\n";

  const bytesA = enc.encode(payloadA);
  const bytesB = enc.encode(payloadB);

  // Slice strictly inside 3-byte UTF-8 Chinese characters (not aligned to char boundaries)
  const sliceBytes = (buf: Uint8Array, step: number) => {
    const out: Uint8Array[] = [];
    for (let i = 0; i < buf.length; i += step) {
      out.push(buf.slice(i, i + step));
    }
    return out;
  };

  let call = 0;
  const fetchImpl = (async () => {
    call++;
    if (call === 1) return makeChunkedResponse(sliceBytes(bytesA, 2), 8);
    return makeChunkedResponse(sliceBytes(bytesB, 2), 8);
  }) as typeof fetch;

  const eventsA: StreamEvent[] = [];
  const eventsB: StreamEvent[] = [];

  await Promise.all([
    streamManagerTranslate(
      "http://127.0.0.1:19852",
      "tok",
      {
        segments: [{ index: 0, source: "A", priority: 0 }],
        source_lang: "en",
        target_lang: "zh-CN",
        domain: "https://example.com",
      },
      newTrace(),
      new AbortController().signal,
      (ev) => eventsA.push(ev),
      fetchImpl,
    ),
    streamManagerTranslate(
      "http://127.0.0.1:19852",
      "tok",
      {
        segments: [{ index: 0, source: "B", priority: 0 }],
        source_lang: "en",
        target_lang: "zh-CN",
        domain: "https://example.com",
      },
      newTrace(),
      new AbortController().signal,
      (ev) => eventsB.push(ev),
      fetchImpl,
    ),
  ]);

  assert.equal(eventsA.length, 1);
  assert.equal(eventsB.length, 1);
  assert.equal(eventsA[0].type, "segment");
  assert.equal(eventsB[0].type, "segment");
  if (eventsA[0].type === "segment") {
    assert.equal(eventsA[0].translation, "你好世界，这是并发流甲的中文译文。");
  }
  if (eventsB[0].type === "segment") {
    assert.equal(eventsB[0].translation, "早上好朋友，这是并发流乙的测试内容。");
  }
});
