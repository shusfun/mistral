import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_TRANSLATE_LIMITS,
  countCodePoints,
  evaluateTranslateInput,
  formatDetectedSourceLabel,
  isTranslationStale,
  normalizeDetectedSourceLang,
  normalizeLimits,
  normalizeSwappableLang,
  pushTranslationHistory,
  resolveDetectedSourceLang,
  type TranslatedSnapshot,
  type TranslationHistoryEntry,
} from "../src/translate-input";
import {
  applyStreamEvent,
  computeSegmentPlan,
  createStreamId,
  parseNdjsonChunk,
  type StreamSegmentItem,
} from "../src/translate-stream";

test("normalizeLimits 使用契约默认值并过滤零值、负数和空值", () => {
  assert.deepEqual(normalizeLimits(undefined), DEFAULT_TRANSLATE_LIMITS);
  assert.deepEqual(normalizeLimits(null), DEFAULT_TRANSLATE_LIMITS);
  assert.deepEqual(
    normalizeLimits({ max_segments: 0, max_segment_chars: -5, max_total_chars: Number.NaN }),
    DEFAULT_TRANSLATE_LIMITS,
  );
  assert.deepEqual(
    normalizeLimits({ max_segments: 100, max_segment_chars: 2000, max_total_chars: 10000 }),
    { max_segments: 100, max_segment_chars: 2000, max_total_chars: 10000 },
  );
});

test("countCodePoints 按 Unicode 码点计数而非 UTF-16 长度", () => {
  assert.equal(countCodePoints(""), 0);
  assert.equal(countCodePoints("abc"), 3);
  assert.equal(countCodePoints("你好"), 2);
  assert.equal(countCodePoints("😀🚀"), 2);
});

test("evaluateTranslateInput 覆盖空输入、短文本、80% 提示与三项超限边界且不截断原文", () => {
  const empty = evaluateTranslateInput("");
  assert.equal(empty.segmentCount, 0);
  assert.equal(empty.totalChars, 0);
  assert.equal(empty.canSubmit, false);
  assert.equal(empty.exceeded.any, false);
  assert.equal(empty.nearLimit.any, false);
  assert.equal(empty.isShortText, false);

  const short = evaluateTranslateInput("Hello world");
  assert.equal(short.segmentCount, 1);
  assert.equal(short.isShortText, true);
  assert.equal(short.canSubmit, true);

  const longSingle = evaluateTranslateInput("a".repeat(121));
  assert.equal(longSingle.segmentCount, 1);
  assert.equal(longSingle.isShortText, false);

  const limits = { max_segments: 10, max_segment_chars: 10, max_total_chars: 20 };

  // 恰好 80%：提示上限但仍允许发送
  const nearTotal = evaluateTranslateInput("12345678\n\n12345678", { limits });
  assert.equal(nearTotal.totalChars, 16);
  assert.equal(nearTotal.nearLimit.totalChars, true);
  assert.equal(nearTotal.nearLimit.segmentChars, true);
  assert.equal(nearTotal.nearLimit.segments, false);
  assert.equal(nearTotal.exceeded.any, false);
  assert.equal(nearTotal.canSubmit, true);

  // 恰好 100% 边界：允许发送
  const exact = evaluateTranslateInput("1234567890\n\n1234567890", { limits });
  assert.equal(exact.maxSegmentChars, 10);
  assert.equal(exact.totalChars, 20);
  assert.equal(exact.exceeded.any, false);
  assert.equal(exact.canSubmit, true);

  // 单段超限：记录段序号，不截断原文
  const overSeg = evaluateTranslateInput("ok\n\n😀1234567890", { limits });
  assert.equal(overSeg.exceeded.segmentChars, true);
  assert.equal(overSeg.exceededSegmentIndex, 1);
  assert.equal(overSeg.segments[1].merged, "😀1234567890");
  assert.equal(overSeg.canSubmit, false);

  // 总字数超限
  const overTotal = evaluateTranslateInput("12345678\n\n12345678\n\n12345", { limits });
  assert.equal(overTotal.exceeded.totalChars, true);
  assert.equal(overTotal.exceeded.segmentChars, false);
  assert.equal(overTotal.canSubmit, false);

  // 段数超限
  const manyText = Array.from({ length: 11 }, (_, i) => `p${i}`).join("\n\n");
  const overCount = evaluateTranslateInput(manyText, { limits });
  assert.equal(overCount.exceeded.segments, true);
  assert.equal(overCount.segmentCount, 11);
  assert.equal(overCount.canSubmit, false);
});

test("isTranslationStale 正确检测原文及参数变化", () => {
  const snap: TranslatedSnapshot = {
    text: "Hello\n\nWorld",
    targetLang: "zh-CN",
    routing: "local-first",
    model: "",
    preserveLines: false,
  };
  assert.equal(isTranslationStale({ ...snap }, snap), false);
  assert.equal(isTranslationStale({ ...snap, text: "Hello\n\nWorld!" }, snap), true);
  assert.equal(isTranslationStale({ ...snap, targetLang: "ja" }, snap), true);
  assert.equal(isTranslationStale({ ...snap, routing: "cloud-only" }, snap), true);
  assert.equal(isTranslationStale({ ...snap, model: "m2" }, snap), true);
  assert.equal(isTranslationStale({ ...snap, preserveLines: true }, snap), true);
  assert.equal(isTranslationStale({ ...snap }, null), false);
});

test("computeSegmentPlan 保留未改动段落，仅重译修改段，且全部 priority 为 0", () => {
  const prev: StreamSegmentItem[] = [
    { index: 0, source: "Alpha", raw_source: "Alpha", translation: "阿尔法", channel: "local", status: "done" },
    { index: 1, source: "Beta", raw_source: "Beta", translation: "贝塔", channel: "cache", status: "done" },
    { index: 2, source: "Alpha", raw_source: "Alpha", translation: "阿尔法2", channel: "local", status: "done" },
  ];

  // 修改第二段，保留两段未改动的 Alpha
  const plan = computeSegmentPlan(
    [
      { merged: "Alpha", raw: "Alpha" },
      { merged: "Beta edited", raw: "Beta edited" },
      { merged: "Alpha", raw: "Alpha" },
    ],
    prev,
    true,
  );
  assert.equal(plan.unchangedCount, 2);
  assert.equal(plan.items[0].status, "done");
  assert.equal(plan.items[0].translation, "阿尔法");
  assert.equal(plan.items[1].status, "loading");
  assert.equal(plan.items[1].translation, undefined);
  assert.equal(plan.items[2].status, "done");
  assert.equal(plan.items[2].translation, "阿尔法2");
  assert.deepEqual(plan.toTranslate, [{ index: 1, source: "Beta edited", priority: 0 }]);

  // 切换目标语言等场景禁用复用
  const fullPlan = computeSegmentPlan(
    [{ merged: "Alpha", raw: "Alpha" }],
    prev,
    false,
  );
  assert.equal(fullPlan.unchangedCount, 0);
  assert.equal(fullPlan.items[0].status, "loading");
  assert.deepEqual(fullPlan.toTranslate, [{ index: 0, source: "Alpha", priority: 0 }]);
});

test("applyStreamEvent 按段落索引更新成功与错误（含 route_id 和 retry_after_seconds）", () => {
  const base: StreamSegmentItem[] = [
    { index: 0, source: "One", status: "loading" },
    { index: 1, source: "Two", status: "loading" },
  ];

  const afterCache = applyStreamEvent(base, {
    type: "segment",
    index: 0,
    translation: "一",
    channel: "cache",
    source_kind: "pack:core",
  });
  assert.equal(afterCache[0].status, "done");
  assert.equal(afterCache[0].translation, "一");
  assert.equal(afterCache[0].source_kind, "pack:core");
  assert.equal(afterCache[1].status, "loading");

  const afterFail = applyStreamEvent(afterCache, {
    type: "segment",
    index: 1,
    error: "cloud_rate_limited",
    route_id: "ch_abc",
    retry_after_seconds: 5,
  });
  assert.equal(afterFail[0].status, "done");
  assert.equal(afterFail[1].status, "error");
  assert.equal(afterFail[1].error, "cloud_rate_limited");
  assert.equal(afterFail[1].route_id, "ch_abc");
  assert.equal(afterFail[1].retry_after_seconds, 5);

  // 越界索引不破坏状态
  const ignored = applyStreamEvent(afterFail, {
    type: "segment",
    index: 99,
    translation: "ignored",
  });
  assert.equal(ignored, afterFail);
});

test("parseNdjsonChunk 处理半行、空行与连续分块且不死循环", () => {
  const step1 = parseNdjsonChunk("", '{"type":"stage"}\n\n{"type":"seg');
  assert.deepEqual(step1.lines, ['{"type":"stage"}']);
  assert.equal(step1.rest, '{"type":"seg');

  const step2 = parseNdjsonChunk(step1.rest, 'ment","index":0}\r\n');
  assert.deepEqual(step2.lines, ['{"type":"segment","index":0}']);
  assert.equal(step2.rest, "");

  const empty = parseNdjsonChunk("", "");
  assert.deepEqual(empty.lines, []);
  assert.equal(empty.rest, "");
});

test("pushTranslationHistory 仅保留最近 5 条并按原文+目标语言去重", () => {
  const mk = (i: number): TranslationHistoryEntry => ({
    id: `h${i}`,
    source: `s${i}`,
    translation: `t${i}`,
    targetLang: "zh-CN",
    segmentCount: 1,
    timestamp: i,
  });

  let list: TranslationHistoryEntry[] = [];
  for (let i = 1; i <= 6; i++) {
    list = pushTranslationHistory(list, mk(i), 5);
  }
  assert.equal(list.length, 5);
  assert.deepEqual(
    list.map((x) => x.source),
    ["s6", "s5", "s4", "s3", "s2"],
  );

  // 重复项移至队首
  const deduped = pushTranslationHistory(list, { ...mk(3), id: "h3-new", translation: "t3-new" }, 5);
  assert.equal(deduped.length, 5);
  assert.equal(deduped[0].source, "s3");
  assert.equal(deduped[0].translation, "t3-new");
  assert.equal(list[0].source, "s6"); // 不修改原数组

  // 空原文或空译文不写入历史
  const unchanged = pushTranslationHistory(deduped, { ...mk(9), translation: "   " }, 5);
  assert.equal(unchanged, deduped);
});

test("formatDetectedSourceLabel 与 normalizeSwappableLang 映射语言代码", () => {
  assert.equal(formatDetectedSourceLabel(undefined, "zh-CN"), "自动检测");
  assert.equal(formatDetectedSourceLabel("auto", "zh-CN"), "自动检测");
  assert.equal(formatDetectedSourceLabel("en", "zh-CN"), "自动（英语）");
  assert.equal(formatDetectedSourceLabel("en-US", "zh-CN"), "自动（英语）");
  assert.equal(formatDetectedSourceLabel("ja", "en"), "Auto (Japanese)");
  assert.equal(formatDetectedSourceLabel("zh-CN", "zh-CN"), "自动（简体中文）");
  assert.equal(formatDetectedSourceLabel("fr", "zh-CN"), "自动（法语）");

  assert.equal(normalizeSwappableLang("en-US"), "en");
  assert.equal(normalizeSwappableLang("zh"), "zh-CN");
  assert.equal(normalizeSwappableLang("zh-Hant"), "zh-TW");
  assert.equal(normalizeSwappableLang("ja-JP"), "ja");
  assert.equal(normalizeSwappableLang("ko"), "ko");
  assert.equal(normalizeSwappableLang("auto"), null);
  assert.equal(normalizeSwappableLang(undefined), null);
});

test("normalizeDetectedSourceLang 与 resolveDetectedSourceLang 优先采用后端检测语言", () => {
  assert.equal(normalizeDetectedSourceLang("EN"), "en");
  assert.equal(normalizeDetectedSourceLang("  ja "), "ja");
  assert.equal(normalizeDetectedSourceLang("auto"), undefined);
  assert.equal(normalizeDetectedSourceLang("*"), undefined);
  assert.equal(normalizeDetectedSourceLang(""), undefined);
  assert.equal(normalizeDetectedSourceLang(null), undefined);

  // 自动检测模式：后端值优先于前端兜底值
  assert.equal(resolveDetectedSourceLang("auto", "ja", "en"), "ja");
  assert.equal(resolveDetectedSourceLang(undefined, "ZH", "en"), "zh");
  // 后端未给或无效时回退到前端检测
  assert.equal(resolveDetectedSourceLang("auto", undefined, "en"), "en");
  assert.equal(resolveDetectedSourceLang("auto", "auto", "fr"), "fr");
  assert.equal(resolveDetectedSourceLang("auto", "", undefined), undefined);
  // 非自动检测源语言时不展示检测结果
  assert.equal(resolveDetectedSourceLang("en", "ja", "fr"), undefined);
});

test("applyStreamEvent 写入并保留段落级 detected_source_lang", () => {
  const base: StreamSegmentItem[] = [{ index: 0, source: "こんにちは", status: "loading" }];
  const withLang = applyStreamEvent(base, {
    type: "segment",
    index: 0,
    translation: "你好",
    channel: "cloud",
    route_id: "ch_deepl003",
    detected_source_lang: "JA",
  });
  assert.equal(withLang[0].detected_source_lang, "ja");

  // 后续省略该字段的段落更新不清空已有检测结果
  const kept = applyStreamEvent(withLang, {
    type: "segment",
    index: 0,
    translation: "你好！",
    channel: "cloud",
    route_id: "ch_deepl003",
  });
  assert.equal(kept[0].detected_source_lang, "ja");
});

test("createStreamId 每次生成唯一且符合后端校验格式的标识", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 20; i++) {
    const id = createStreamId();
    assert.match(id, /^[a-zA-Z0-9-]{1,64}$/);
    assert.equal(seen.has(id), false);
    seen.add(id);
  }
});
