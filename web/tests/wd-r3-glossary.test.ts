import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { formatGlossarySourceLabel, type GlossaryEntryView } from "../src/glossary-view";
import * as glossaryPageView from "../src/pages/glossary/glossary-page-view";
import { applyTableQuery } from "../src/ui/data-table-model";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(HERE, "..");
const GLOSSARY_DIR = path.join(WEB_ROOT, "src", "pages", "glossary");

function readGlossaryFile(name: string): string {
  return fs.readFileSync(path.join(GLOSSARY_DIR, name), "utf8");
}

function makeEntry(
  id: number,
  overrides: Partial<GlossaryEntryView> = {},
): GlossaryEntryView {
  const en = overrides.en ?? `term-${id}`;
  return {
    id,
    en,
    en_norm: en.toLowerCase(),
    target_lang: "zh-CN",
    translation: `译文-${id}`,
    keep_original: false,
    source: "manual",
    status: "active",
    confidence: 1,
    examples: [],
    created_at: 1000 + id,
    updated_at: 1000 + id,
    ...overrides,
  };
}

test("WD-R3 #1: seed source label is 导入/Imported and source filter counts sum to total", () => {
  assert.equal(formatGlossarySourceLabel("seed", false), "导入");
  assert.equal(formatGlossarySourceLabel("seed", true), "Imported");
  assert.equal(formatGlossarySourceLabel("manual", false), "手动");
  assert.equal(formatGlossarySourceLabel("auto", false), "自动");

  // 44 entries: 7 manual + 10 pending(auto) + 27 seed = 44 (also with overlapping keep_original)
  const rows44: GlossaryEntryView[] = [
    ...Array.from({ length: 7 }, (_, i) =>
      makeEntry(i + 1, { source: "manual", status: "active", keep_original: i < 2 }),
    ),
    ...Array.from({ length: 10 }, (_, i) =>
      makeEntry(8 + i, { source: "auto", status: "pending", confidence: 0.9 }),
    ),
    ...Array.from({ length: 27 }, (_, i) =>
      makeEntry(18 + i, { source: "seed", status: "active", keep_original: i === 0 }),
    ),
  ];
  assert.equal(rows44.length, 44);

  const counts = glossaryPageView.countVisibleGlossaryRows(rows44) as ReturnType<
    typeof glossaryPageView.countVisibleGlossaryRows
  > & { seed: number };
  assert.equal(counts.total, 44);
  assert.equal(counts.pending, 10);
  assert.equal(counts.keepOriginal, 3);
  assert.equal(counts.manual, 7);
  assert.equal(counts.auto, 10);
  assert.equal(counts.seed, 27);
  assert.equal(counts.manual + counts.auto + counts.seed, counts.total);

  const buildTermsFilters = (
    glossaryPageView as Record<string, unknown>
  ).buildTermsFilters as
    | ((en: boolean) => Array<{ key: string; label: string; test: (row: GlossaryEntryView) => boolean }>)
    | undefined;
  assert.equal(typeof buildTermsFilters, "function", "expected buildTermsFilters export");
  const filters = buildTermsFilters!(false);
  assert.deepEqual(
    filters.map((f) => [f.key, f.label]),
    [
      ["pending", "待确认"],
      ["keep_original", "保留原文"],
      ["manual", "手动"],
      ["auto", "自动"],
      ["seed", "导入"],
    ],
  );
  const queried = applyTableQuery(
    rows44,
    { search: "", filterKey: null, page: 1, pageSize: 25 },
    { filters },
  );
  assert.equal(
    queried.filterCounts.manual + queried.filterCounts.auto + queried.filterCounts.seed,
    queried.total,
  );
  assert.equal(queried.filterCounts.seed, 27);
});

test("WD-R3 #2: TermsTable bulkActions excludes delete and TermsTab exposes delete-selected in section menu", () => {
  const tableSrc = readGlossaryFile("TermsTable.tsx");
  const bulkStart = tableSrc.indexOf("const bulkActions");
  assert.ok(bulkStart >= 0, "expected bulkActions declaration");
  const bulkEnd = tableSrc.indexOf("];", bulkStart);
  assert.ok(bulkEnd > bulkStart);
  const bulkBlock = tableSrc.slice(bulkStart, bulkEnd);
  assert.doesNotMatch(bulkBlock, /key:\s*["']delete["']/);
  assert.doesNotMatch(bulkBlock, /danger:\s*true/);
  assert.match(bulkBlock, /key:\s*["']adopt["']/);
  assert.match(bulkBlock, /key:\s*["']reject["']/);

  const tabSrc = readGlossaryFile("TermsTab.tsx");
  assert.match(tabSrc, /delete-selected/);
  assert.match(tabSrc, /删除已选/);
  assert.match(tabSrc, /level="bulk"/);
});

test("WD-R3 #3: targetLangLabel resolves from shared targetLanguages with fallback", () => {
  const targetLangLabel = (
    glossaryPageView as Record<string, unknown>
  ).targetLangLabel as ((code: string, lang?: string) => string) | undefined;
  assert.equal(typeof targetLangLabel, "function", "expected targetLangLabel export");
  assert.equal(targetLangLabel!("zh-CN", "zh-CN"), "简体中文");
  assert.equal(targetLangLabel!("zh-cn", "zh-CN"), "简体中文");
  assert.equal(targetLangLabel!("zh-CN", "en"), "Simplified Chinese");
  // shared/translation-rules.json stores ja.zhLabel = "日本語" (single source of truth)
  assert.equal(targetLangLabel!("ja", "zh-CN"), "日本語");
  assert.equal(targetLangLabel!("ja-JP", "zh-CN"), "日本語");
  assert.equal(targetLangLabel!("JA", "en"), "Japanese");
  assert.equal(targetLangLabel!("fr-FR", "zh-CN"), "fr-FR");
  assert.equal(targetLangLabel!("", "zh-CN"), "");

  const tabSrc = readGlossaryFile("TermsTab.tsx");
  assert.match(tabSrc, /targetLangLabel\(targetLang,\s*uiLang\)/);
  assert.match(tabSrc, /共 \$\{stats\.total\} 条（上限 \$\{limit\}）/);
});

test("WD-R3 #4: TermsImportDialog explains CSV/JSON fields and disables import when empty", () => {
  const src = readGlossaryFile("TermsImportDialog.tsx");
  assert.match(src, /三列依次是：英文原词、译文、是否保留原文（true \/ false，可省略）/);
  assert.match(src, /每项含 en（英文原词）、translation（译文）、keep_original（是否保留原文，可省略）/);
  assert.match(src, /disabled=\{!text\.trim\(\)\}/);
});

test("WD-R3 #5: TermsTable empty button is secondary and RevisionsTab hides menu when empty", () => {
  const tableSrc = readGlossaryFile("TermsTable.tsx");
  const emptyStart = tableSrc.indexOf("<EmptyState");
  const emptyEnd = tableSrc.indexOf("</EmptyState>", emptyStart);
  assert.ok(emptyStart >= 0 && emptyEnd > emptyStart);
  const emptyBlock = tableSrc.slice(emptyStart, emptyEnd);
  assert.doesNotMatch(emptyBlock, /variant\s*=\s*["']primary["']/);
  assert.match(emptyBlock, /variant\s*=\s*["']secondary["']/);

  const revSrc = readGlossaryFile("RevisionsTab.tsx");
  assert.match(revSrc, /actions=\{totalCount > 0 \? <Menu /);
});

// WL 条目 14：空态不再重复页头副标题里的优先级链路（规则变了），改为断言不重复。
test("WD-R3 #6: PacksTab empty state includes format explanation without repeating header priority chain", () => {
  const src = readGlossaryFile("PacksTab.tsx");
  assert.match(src, /词库包是别人整理好的离线译法表（\.jsonl 或 \.gz），命中时直接返回，不调用模型。/);
  assert.doesNotMatch(src, /优先级：人工修订 › 离线词库包 › 术语表 › 模型翻译。/);
});

test("WD-R3 #7: glossary copy normalization", () => {
  assert.deepEqual(
    glossaryPageView.formatGlossaryStatusText({ status: "pending", confidence: 0.9 }, false),
    { state: "attention", label: "待确认 · AI 把握 90%" },
  );

  const tableSrc = readGlossaryFile("TermsTable.tsx");
  assert.match(tableSrc, /搜索原词或译文/);
  assert.doesNotMatch(tableSrc, /搜索英文或译名/);
  assert.match(tableSrc, /header: en \? "Translation" : "译文"/);

  const protectedSrc = readGlossaryFile("ProtectedTermsSection.tsx");
  assert.match(protectedSrc, /单个不超过 \$\{resolvedLimits\.max_bytes\} 字节（约 \$\{Math\.floor\(resolvedLimits\.max_bytes \/ 3\)\} 个汉字）/);

  for (const file of fs.readdirSync(GLOSSARY_DIR)) {
    if (!/\.(ts|tsx)$/.test(file)) continue;
    const content = readGlossaryFile(file);
    assert.doesNotMatch(content, /[『』]/, `${file} must not contain 『』 quotes`);
  }
});
