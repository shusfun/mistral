import assert from "node:assert/strict";
import test from "node:test";
import { formatConcurrencyLine } from "../src/pages/channels/channel-route";

test("G3: formatConcurrencyLine 格式化灰字文案与空值边界", () => {
  assert.equal(formatConcurrencyLine(undefined, false), "");
  assert.equal(formatConcurrencyLine(null, false), "");
  assert.equal(formatConcurrencyLine({}, false), "");
  assert.equal(formatConcurrencyLine({ concurrency_limit: 0, waiting: 2 }, false), "");
  assert.equal(formatConcurrencyLine({ concurrency_limit: -1, waiting: 0 }, false), "");
  assert.equal(formatConcurrencyLine({ concurrency_limit: Number.NaN, waiting: 0 }, false), "");
  assert.equal(formatConcurrencyLine({ concurrency_limit: Number.POSITIVE_INFINITY, waiting: 1 }, false), "");

  // waiting 被 omitempty 省略时显示 0
  assert.equal(formatConcurrencyLine({ concurrency_limit: 8 }, false), "并发 8 · 排队 0");
  assert.equal(formatConcurrencyLine({ concurrency_limit: 8 }, true), "Concurrency 8 · Queue 0");

  // 正常数值与负/非法 waiting 边界
  assert.equal(formatConcurrencyLine({ concurrency_limit: 8, waiting: 0 }, false), "并发 8 · 排队 0");
  assert.equal(formatConcurrencyLine({ concurrency_limit: 4, waiting: 3 }, false), "并发 4 · 排队 3");
  assert.equal(formatConcurrencyLine({ concurrency_limit: 16, waiting: 12 }, true), "Concurrency 16 · Queue 12");
  assert.equal(formatConcurrencyLine({ concurrency_limit: 8, waiting: -5 }, false), "并发 8 · 排队 0");
  assert.equal(formatConcurrencyLine({ concurrency_limit: 8, waiting: Number.NaN }, false), "并发 8 · 排队 0");
  assert.equal(formatConcurrencyLine({ concurrency_limit: 8.9, waiting: 2.7 }, false), "并发 8 · 排队 2");
});
