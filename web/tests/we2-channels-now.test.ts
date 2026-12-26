import { test } from "node:test";
import assert from "node:assert/strict";
import { formatLastTestSummary } from "../src/pages/channels/channel-display";

test("formatLastTestSummary：测试时间晚于冻结的 now 时不出现「…后」", () => {
  const T = Date.parse("2026-12-26T12:00:00.000Z");
  const res = formatLastTestSummary({ ok: true, at: T + 240_000 }, { en: false, now: T });
  assert.equal(res.text, "刚刚 · 正常");
});
