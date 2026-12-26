import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateTranslateInput } from "../src/translate-input";
import { computeSegmentPlan, type StreamSegmentItem } from "../src/translate-stream";

test("evaluateTranslateInput 将围栏代码块排除出段数与字数上限统计", () => {
  const limits = { max_segments: 2, max_segment_chars: 30, max_total_chars: 40 };
  const code = "```js\n  " + "x".repeat(100) + "\n```";
  const text = `Hello world.\n\n${code}\n\nSecond prose line.`;

  const stats = evaluateTranslateInput(text, { limits });
  assert.equal(stats.segments.length, 3);
  assert.equal(stats.segments[1].verbatim, true);
  assert.equal(stats.segmentCount, 2);
  assert.equal(stats.verbatimCount, 1);
  assert.equal(stats.maxSegmentChars, "Second prose line.".length);
  assert.equal(stats.totalChars, "Hello world.".length + "Second prose line.".length);
  assert.equal(stats.exceeded.any, false);
  assert.equal(stats.canSubmit, true);
  assert.equal(stats.isShortText, false);

  // 仅包含代码块时也允许提交（直接原样展示，不发请求），且不算短文本大字号模式
  const onlyCode = evaluateTranslateInput(code, { limits });
  assert.equal(onlyCode.segments.length, 1);
  assert.equal(onlyCode.segmentCount, 0);
  assert.equal(onlyCode.verbatimCount, 1);
  assert.equal(onlyCode.totalChars, 0);
  assert.equal(onlyCode.exceeded.any, false);
  assert.equal(onlyCode.isShortText, false);
  assert.equal(onlyCode.canSubmit, true);
});

test("computeSegmentPlan 跳过 verbatim 代码块，不放入 toTranslate 且原样标记为 done", () => {
  const code = "```py\n  def f():\n\n    return 1\n```";
  const prev: StreamSegmentItem[] = [
    {
      index: 0,
      source: "Intro",
      raw_source: "Intro",
      translation: "介绍",
      channel: "local",
      status: "done",
    },
  ];

  const plan = computeSegmentPlan(
    [
      { merged: "Intro", raw: "Intro" },
      { merged: code, raw: code, verbatim: true },
      { merged: "Outro", raw: "Outro" },
    ],
    prev,
    true,
  );

  assert.equal(plan.unchangedCount, 1);
  assert.deepEqual(plan.toTranslate, [{ index: 2, source: "Outro", priority: 0 }]);
  assert.equal(plan.items[1].status, "done");
  assert.equal(plan.items[1].source, code);
  assert.equal(plan.items[1].raw_source, code);
  assert.equal(plan.items[1].translation, code);
  assert.equal(plan.items[1].channel, "verbatim");
  assert.equal(plan.items[1].source_kind, "verbatim");
});
