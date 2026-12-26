import assert from "node:assert/strict";
import { test } from "node:test";
import {
  nextProtectedTerms,
  utf8ByteLength,
  type GlossaryBatchView,
  type GlossaryEntryView,
} from "../src/glossary-view";
import {
  buildRevisionPayload,
  countVisibleGlossaryRows,
  formatCurateLastResult,
  formatCurateScheduleLine,
  formatGlossaryExportCsv,
  formatGlossaryExportJson,
  formatGlossaryStatusText,
  formatRevisionDomainLabel,
  getStatusPendingGlossary,
  isPackFileName,
  parseCsvRecords,
  parseGlossaryImportFile,
  resolveGlossaryHeaderAction,
  resolveGlossaryTab,
  sortGlossaryRows,
  validateRevisionInput,
} from "../src/pages/glossary/glossary-page-view";
import type { StatusResponse } from "../src/types";

function makeEntry(overrides: Partial<GlossaryEntryView> & { id: number; en: string }): GlossaryEntryView {
  return {
    en_norm: overrides.en.toLowerCase(),
    target_lang: "zh-CN",
    translation: "译名",
    keep_original: false,
    source: "manual",
    status: "active",
    confidence: 1,
    examples: [],
    created_at: 1000,
    updated_at: 1000,
    ...overrides,
  };
}

test("resolveGlossaryTab defaults empty/unknown subpath to terms", () => {
  assert.equal(resolveGlossaryTab(""), "terms");
  assert.equal(resolveGlossaryTab("unknown"), "terms");
  assert.equal(resolveGlossaryTab("terms"), "terms");
  assert.equal(resolveGlossaryTab("revisions"), "revisions");
  assert.equal(resolveGlossaryTab("packs/detail"), "packs");
  assert.equal(resolveGlossaryTab("curate"), "curate");
});

test("resolveGlossaryHeaderAction matches tab primary action rules", () => {
  assert.equal(resolveGlossaryHeaderAction("terms", false), "新增术语");
  assert.equal(resolveGlossaryHeaderAction("revisions", false), "新增修订");
  assert.equal(resolveGlossaryHeaderAction("packs", false), "导入词库包");
  assert.equal(resolveGlossaryHeaderAction("curate", false), null);
  assert.equal(resolveGlossaryHeaderAction("curate", true), null);
});

test("sortGlossaryRows puts pending first and excludes rejected while keeping relative order", () => {
  const rows = [
    makeEntry({ id: 1, en: "alpha", status: "active" }),
    makeEntry({ id: 2, en: "beta", status: "pending", source: "auto", confidence: 0.8 }),
    makeEntry({ id: 3, en: "noise", status: "rejected", source: "auto" }),
    makeEntry({ id: 4, en: "gamma", status: "active" }),
    makeEntry({ id: 5, en: "delta", status: "pending", source: "seed", confidence: 0.9 }),
  ];
  const sorted = sortGlossaryRows(rows);
  assert.deepEqual(sorted.map((r) => r.en), ["beta", "delta", "alpha", "gamma"]);

  const counts = countVisibleGlossaryRows(rows);
  assert.deepEqual(counts, {
    total: 4,
    pending: 2,
    keepOriginal: 0,
    manual: 2,
    auto: 1,
    seed: 1,
    autoActive: 0,
  });
});

test("formatGlossaryStatusText maps active -> ok and pending -> attention with percent", () => {
  assert.deepEqual(formatGlossaryStatusText({ status: "active", confidence: 1 }, false), {
    state: "ok",
    label: "生效中",
  });
  assert.deepEqual(formatGlossaryStatusText({ status: "pending", confidence: 0.86 }, false), {
    state: "attention",
    label: "待确认 · AI 把握 86%",
  });
});

test("parseCsvRecords & parseGlossaryImportFile handle quotes, commas, blank lines, keep_original", () => {
  const csv = [
    "",
    "en,translation,keep_original",
    '"circuit, breaker","熔断器, ""快速""",false',
    "",
    "Qingyi,,true",
    "lane,泳道,",
    "",
  ].join("\r\n");

  const raw = parseCsvRecords(csv);
  assert.ok("rows" in raw);
  assert.equal(raw.rows.length, 4);

  const parsed = parseGlossaryImportFile(csv, "csv", "zh-CN", false);
  assert.ok("payload" in parsed);
  assert.equal(parsed.count, 3);
  assert.deepEqual(parsed.payload, {
    target_lang: "zh-CN",
    entries: [
      { en: "circuit, breaker", translation: '熔断器, "快速"', keep_original: false },
      { en: "Qingyi", translation: "", keep_original: true },
      { en: "lane", translation: "泳道", keep_original: false },
    ],
  });
});

test("parseGlossaryImportFile rejects unclosed CSV quotes, invalid JSON, and missing fields", () => {
  const badCsv = 'en,translation\n"unclosed,译文';
  const r1 = parseGlossaryImportFile(badCsv, "csv", "zh-CN", false);
  assert.ok("error" in r1);

  const r2 = parseGlossaryImportFile("{bad json", "json", "zh-CN", false);
  assert.ok("error" in r2);

  const r3 = parseGlossaryImportFile('[{"en":"foo"}]', "json", "zh-CN", false);
  assert.ok("error" in r3);

  const okJson = parseGlossaryImportFile(
    '[{"en":"contract","translation":"契约"},{"en":"mistral","keep_original":true}]',
    "json",
    "ja",
    false,
  );
  assert.ok("payload" in okJson);
  assert.equal(okJson.payload.target_lang, "ja");
  assert.equal(okJson.payload.entries.length, 2);
});

test("export CSV and JSON omit rejected rows and escape commas/quotes", () => {
  const entries = [
    makeEntry({ id: 1, en: 'a, "b"', translation: "甲", status: "active" }),
    makeEntry({ id: 2, en: "Qingyi", translation: "", keep_original: true, status: "active" }),
    makeEntry({ id: 3, en: "drop", translation: "丢弃", status: "rejected" }),
  ];
  const csv = formatGlossaryExportCsv(entries);
  assert.equal(csv, 'en,translation,keep_original\n"a, ""b""",甲,false\nQingyi,,true\n');

  const json = JSON.parse(formatGlossaryExportJson(entries)) as Array<Record<string, unknown>>;
  assert.equal(json.length, 2);
  assert.equal(json[0].en, 'a, "b"');
  assert.equal(json[1].keep_original, true);
});

test("nextProtectedTerms uses global base (negative check against deduped view) and enforces limits", () => {
  // global 比展示去重视图多出 "Novara"（已在术语表 keep_original），回写必须保留它。
  const dedupView = ["Qingyi"];
  const globalList = ["Qingyi", "Novara"];
  assert.notDeepEqual(dedupView, globalList);

  const added = nextProtectedTerms(globalList, { type: "add", term: "Mistral" });
  assert.ok("terms" in added);
  assert.deepEqual(added.terms, ["Qingyi", "Novara", "Mistral"]);

  const removed = nextProtectedTerms(globalList, { type: "remove", term: "Qingyi" });
  assert.ok("terms" in removed);
  assert.deepEqual(removed.terms, ["Novara"]);

  // 负向 1：65 字节超限
  const word65 = "a".repeat(65);
  assert.equal(utf8ByteLength(word65), 65);
  const tooLong = nextProtectedTerms(globalList, { type: "add", term: word65 });
  assert.ok("error" in tooLong);
  assert.match(tooLong.error, /64 字节/);

  // 负向 1b：多字节 UTF-8 超过 64 字节（22 个汉字 = 66 字节）
  const cjk66 = "词".repeat(22);
  assert.equal(utf8ByteLength(cjk66), 66);
  assert.ok("error" in nextProtectedTerms(globalList, { type: "add", term: cjk66 }));

  // 负向 2：第 501 个超限
  const full500 = Array.from({ length: 500 }, (_, i) => `term-${i}`);
  const overLimit = nextProtectedTerms(full500, { type: "add", term: "term-500" });
  assert.ok("error" in overLimit);
  assert.match(overLimit.error, /500/);

  // 负向 3：重复（区分大小写）
  const dup = nextProtectedTerms(globalList, { type: "add", term: "Novara" });
  assert.ok("error" in dup);
  assert.match(dup.error, /已存在/);

  // 大小写不同允许添加
  const diffCase = nextProtectedTerms(globalList, { type: "add", term: "novara" });
  assert.ok("terms" in diffCase);
  assert.deepEqual(diffCase.terms, ["Qingyi", "Novara", "novara"]);
});

test("curate schedule line and last result render skipped as gray off (not fault)", () => {
  const now = Date.parse("2026-12-26T20:00:00Z");
  const sched = formatCurateScheduleLine({
    enabled: true,
    frequency: "daily",
    nextRunAt: "2026-12-26T21:00:00Z",
    en: false,
    now,
  });
  assert.match(sched.text, /下次：/);
  assert.match(sched.text, /只在有新缓存时运行/);

  const skipRes = formatCurateLastResult({
    curateOp: { state: "success", step: "no_candidates", detail: "", error: "" },
    lastSkipReason: "no_candidates",
    lastSkipAt: "2026-12-26T21:02:00+08:00",
    en: false,
  });
  assert.ok(skipRes);
  assert.equal(skipRes.state, "off");
  assert.match(skipRes.text, /已跳过：/);

  const skippedBatch: GlossaryBatchView = {
    id: "b1",
    target_lang: "zh-CN",
    added_count: 0,
    updated_count: 0,
    pending_count: 0,
    rejected_count: 0,
    calls_used: 0,
    status: "skipped",
    reason: "no_new_cache",
    created_at: Math.floor(now / 1000),
  };
  const batchRes = formatCurateLastResult({ latestBatch: skippedBatch, en: false });
  assert.ok(batchRes);
  assert.equal(batchRes.state, "off");

  const failRes = formatCurateLastResult({
    curateOp: { state: "failed", step: "curating", detail: "", error: "timeout" },
    en: false,
  });
  assert.ok(failRes);
  assert.equal(failRes.state, "fault");
  assert.match(failRes.text, /timeout/);
});

test("revision helpers, pack filename check, and status pending reader", () => {
  assert.equal(formatRevisionDomainLabel("*", false), "所有网站");
  assert.equal(formatRevisionDomainLabel("docs.example.com", false), "docs.example.com");
  assert.ok(validateRevisionInput({ source: "", translation: "译文" }, false).source);
  assert.ok(validateRevisionInput({ source: "hi", translation: "  " }, false).translation);
  assert.deepEqual(buildRevisionPayload({ source: " hi ", translation: " 你好 ", domain: "" }, "zh-CN"), {
    source: "hi",
    translation: "你好",
    source_lang: "auto",
    target_lang: "zh-CN",
    domain: "*",
  });
  assert.equal(isPackFileName("tech.jsonl"), true);
  assert.equal(isPackFileName("tech.jsonl.gz"), true);
  assert.equal(isPackFileName("tech.txt"), false);

  const mockStatus = { glossary: { pending: 3 } } as unknown as StatusResponse;
  assert.equal(getStatusPendingGlossary(mockStatus), 3);
  assert.equal(getStatusPendingGlossary({} as StatusResponse), 0);
});
