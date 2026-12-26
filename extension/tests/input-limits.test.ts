import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chunkSegmentsByLimits,
  DEFAULT_TRANSLATION_LIMITS,
  normalizeLimits,
  splitOversizedSegments,
  unicodeLength,
} from "../src/segments";

test("E-15 / C4: unicodeLength counts code points, not UTF-16 code units", () => {
  assert.equal(unicodeLength("hello"), 5);
  assert.equal(unicodeLength("中文测试"), 4);
  assert.equal("😀".length, 2);
  assert.equal(unicodeLength("😀"), 1);
  assert.equal(unicodeLength("A😀中"), 3);
});

test("E-15 / C4: normalizeLimits uses capabilities limits or falls back to 8000/256/64000", () => {
  assert.deepEqual(normalizeLimits(undefined), {
    max_segment_chars: 8000,
    max_segments: 256,
    max_total_chars: 64000,
  });
  assert.deepEqual(
    normalizeLimits({
      max_segments: 128,
      max_segment_chars: 4000,
      max_total_chars: -1,
    }),
    {
      max_segments: 128,
      max_segment_chars: 4000,
      max_total_chars: DEFAULT_TRANSLATION_LIMITS.max_total_chars,
    },
  );
});

test("E-15 / C4: splitOversizedSegments splits long Unicode segments without losing text", () => {
  const longText = "第一句话。".repeat(20) + "😀".repeat(10);
  const { expanded, mapping, hasSplits } = splitOversizedSegments(
    [
      { index: 0, source: "short", priority: 0 },
      { index: 1, source: longText, priority: 0 },
    ],
    20,
  );
  assert.equal(hasSplits, true);
  assert.ok(expanded.length > 2);
  assert.ok(expanded.every((s) => unicodeLength(s.source) <= 20));
  const rebuilt = mapping
    .filter((m) => m.origIndex === 1)
    .sort((a, b) => a.partIndex - b.partIndex)
    .map((m) => m.segment.source)
    .join("");
  assert.equal(rebuilt, longText);
});

test("E-15 / C4: chunkSegmentsByLimits respects max_segments and max_total_chars", () => {
  const chunks = chunkSegmentsByLimits(
    [{ source: "aaaa" }, { source: "bbbb" }, { source: "cccc" }],
    { max_segments: 2, max_segment_chars: 10, max_total_chars: 7 },
  );
  assert.equal(chunks.length, 3);
});
