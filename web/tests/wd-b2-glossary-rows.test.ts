import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { filterGlossaryEntries, type GlossaryEntryView } from "../src/glossary-view";
import { applyTableQuery } from "../src/ui/data-table-model";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(HERE, "..");
const NEW_TERMS_TABLE_PATH = path.join(WEB_ROOT, "src", "pages", "glossary", "TermsTable.tsx");
const NEW_VIEW_PATH = path.join(WEB_ROOT, "src", "pages", "glossary", "glossary-page-view.ts");
const LEGACY_SECTION_PATH = path.join(WEB_ROOT, "src", "components", "GlossarySection.tsx");

function makeEntry(
  id: number,
  en: string,
  overrides: Partial<GlossaryEntryView> = {},
): GlossaryEntryView {
  return {
    id,
    en,
    en_norm: en.toLowerCase(),
    target_lang: "zh-CN",
    translation: `译名-${id}`,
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

const TEN_ACTIVE_AND_PENDING: GlossaryEntryView[] = [
  makeEntry(1, "glossary curate", { source: "auto", status: "pending", confidence: 1 }),
  makeEntry(2, "failover", { source: "auto", status: "pending", confidence: 1 }),
  makeEntry(3, "T3 PowerTools", { keep_original: true, translation: "" }),
  makeEntry(4, "cold start"),
  makeEntry(5, "mistral", { keep_original: true, translation: "" }),
  makeEntry(6, "circuit breaker"),
  makeEntry(7, "runner"),
  makeEntry(8, "envelope"),
  makeEntry(9, "lane"),
  makeEntry(10, "watermark"),
];

const TEN_PLUS_TWO_REJECTED: GlossaryEntryView[] = [
  ...TEN_ACTIVE_AND_PENDING,
  makeEntry(11, "rejected-noise-a", { source: "auto", status: "rejected" }),
  makeEntry(12, "rejected-noise-b", { source: "seed", status: "rejected" }),
];

test("B2 root cause evidence: legacy GlossarySection clamps table to maxHeight=440px", () => {
  const legacySrc = fs.readFileSync(LEGACY_SECTION_PATH, "utf8");
  assert.match(legacySrc, /maxHeight="440px"/);
});

test("B2: new TermsTable removes maxHeight so all 10 rows render without clipping", () => {
  assert.equal(
    fs.existsSync(NEW_TERMS_TABLE_PATH),
    true,
    "expected new web/src/pages/glossary/TermsTable.tsx to exist",
  );
  const tableSrc = fs.readFileSync(NEW_TERMS_TABLE_PATH, "utf8");
  assert.doesNotMatch(
    tableSrc,
    /\bmaxHeight\s*=/,
    "TermsTable must not set maxHeight (clipping the 10th row under sticky header)",
  );
});

test("B2: header count equals rendered row count for 10 entries with and without rejected", async () => {
  assert.equal(
    fs.existsSync(NEW_VIEW_PATH),
    true,
    "expected new web/src/pages/glossary/glossary-page-view.ts to exist",
  );
  const viewMod = (await import("../src/pages/glossary/glossary-page-view")) as {
    countVisibleGlossaryRows: (entries: readonly GlossaryEntryView[]) => { total: number; pending: number };
    sortGlossaryRows: (entries: readonly GlossaryEntryView[]) => GlossaryEntryView[];
  };

  for (const dataset of [TEN_ACTIVE_AND_PENDING, TEN_PLUS_TWO_REJECTED]) {
    const counts = viewMod.countVisibleGlossaryRows(dataset);
    const sorted = viewMod.sortGlossaryRows(dataset);
    const legacyFiltered = filterGlossaryEntries(dataset, { source: "all", query: "" });
    const queried = applyTableQuery(sorted, { search: "", filterKey: null, page: 1, pageSize: 25 }, {});

    assert.equal(counts.total, 10);
    assert.equal(legacyFiltered.length, 10);
    assert.equal(sorted.length, counts.total);
    assert.equal(queried.filteredTotal, counts.total);
    assert.equal(queried.pageRows.length, counts.total);
    assert.equal(queried.pageRows[9]?.en, "watermark");
    assert.equal(counts.pending, 2);
  }
});
