import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { formatAbsolute } from "@shared/design-system/format";
import * as glossaryPageView from "../src/pages/glossary/glossary-page-view";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(HERE, "..");
const GLOSSARY_DIR = path.join(WEB_ROOT, "src", "pages", "glossary");

function readGlossaryFile(name: string): string {
  return fs.readFileSync(path.join(GLOSSARY_DIR, name), "utf8");
}

test("WL-E6 #2: at 900px table width, en column is wide and >= source column", () => {
  const computeTermsColumnWidths = (
    glossaryPageView as Record<string, unknown>
  ).computeTermsColumnWidths as
    | ((tableWidth: number, en?: boolean) => {
        en: number;
        translation: number;
        source: number;
        status: number;
        actions: number;
      })
    | undefined;
  assert.equal(
    typeof computeTermsColumnWidths,
    "function",
    "expected computeTermsColumnWidths export",
  );

  for (const en of [false, true]) {
    const widths = computeTermsColumnWidths!(900, en);
    assert.ok(widths.en >= widths.source, `en (${widths.en}) must be >= source (${widths.source})`);
    assert.ok(widths.en >= 280, `en (${widths.en}) should comfortably fit long phrases at 900px`);
    assert.ok(widths.source <= 76, `source (${widths.source}) should stay compact`);
  }

  // 接近桌面窄阈值 721px 时英文列仍应明显大于来源列
  const narrowDesktop = computeTermsColumnWidths!(721, false);
  assert.ok(
    narrowDesktop.en > narrowDesktop.source,
    `en (${narrowDesktop.en}) must be > source (${narrowDesktop.source}) at 721px`,
  );
  assert.ok(narrowDesktop.en >= 140, `en (${narrowDesktop.en}) must stay legible at 721px`);
});

test("WL-E6 #3: PacksTab empty state hides duplicate header action and avoids repeating subtitle", () => {
  const resolveHeader = glossaryPageView.resolveGlossaryHeaderAction as (
    tab: glossaryPageView.GlossaryTabKey,
    en: boolean,
    options?: { packsEmpty?: boolean },
  ) => string | null;

  assert.equal(resolveHeader("packs", false), "导入词库包");
  assert.equal(resolveHeader("packs", false, { packsEmpty: false }), "导入词库包");
  assert.equal(resolveHeader("packs", false, { packsEmpty: true }), null);
  assert.equal(resolveHeader("packs", true, { packsEmpty: true }), null);

  const pageSrc = readGlossaryFile("GlossaryPage.tsx");
  assert.match(pageSrc, /packsEmpty:\s*packs\.length\s*===\s*0/);

  const packsSrc = readGlossaryFile("PacksTab.tsx");
  const emptyStart = packsSrc.indexOf("<EmptyState");
  const emptyEnd = packsSrc.indexOf("</EmptyState>", emptyStart);
  assert.ok(emptyStart >= 0 && emptyEnd > emptyStart);
  const emptyBlock = packsSrc.slice(emptyStart, emptyEnd);
  assert.doesNotMatch(
    emptyBlock,
    /人工修订\s*›\s*离线词库包\s*›\s*术语表\s*›\s*模型翻译/,
    "PacksTab empty state must not repeat header priority subtitle",
  );
  assert.doesNotMatch(
    emptyBlock,
    /Revisions\s*›\s*Offline packs\s*›\s*Glossary\s*›\s*Model translation/,
    "PacksTab English empty state must not repeat header priority subtitle",
  );
});

test("WL-E6 #4: pending row checkbox border uses deeper semantic token contrast", () => {
  const cssPath = path.join(GLOSSARY_DIR, "glossary.css");
  assert.equal(fs.existsSync(cssPath), true, "expected web/src/pages/glossary/glossary.css");
  const css = fs.readFileSync(cssPath, "utf8");
  assert.match(css, /\.glp-row-pending\s+\.ds-check-box\s+input\[type="checkbox"\]/);
  assert.match(css, /var\(--color-text\)/);
  assert.doesNotMatch(css, /--status-/);
});

test("WL-E6 #5: CurateTab wraps steppers inside unified frame and formats schedule line with absolute time", () => {
  const curateSrc = readGlossaryFile("CurateTab.tsx");
  const matches = curateSrc.match(/class="glp-unit-stepper"/g) ?? [];
  assert.equal(matches.length, 2, "expected both NumberSteppers wrapped in .glp-unit-stepper");

  const css = readGlossaryFile("glossary.css");
  assert.match(css, /\.glp-unit-stepper\s+\.ds-stepper/);
  assert.match(css, /\.glp-unit-stepper\s+\.ds-unit/);

  const now = new Date(2026, 11, 26, 20, 0, 0).getTime();
  const sameDay = new Date(2026, 11, 26, 21, 38, 0).toISOString();
  const sameDayAbs = formatAbsolute(sameDay, "zh-CN");
  const expectedHHMM = sameDayAbs.slice(11, 16);

  const daily = (
    glossaryPageView.formatCurateScheduleLine as (input: {
      enabled: boolean;
      frequency: "daily" | "interval" | "manual";
      intervalHours?: number;
      nextRunAt?: string;
      en: boolean;
      now?: number;
    }) => { text: string; title?: string }
  )({
    enabled: true,
    frequency: "daily",
    nextRunAt: sameDay,
    en: false,
    now,
  });
  assert.equal(daily.text, `每天 · 下次：${expectedHHMM} · 只在有新缓存时运行`);
  assert.ok(daily.title && daily.title.includes(sameDayAbs));

  const nextDay = new Date(2026, 11, 27, 2, 15, 0).toISOString();
  const nextDayAbs = formatAbsolute(nextDay, "zh-CN");
  const interval = (
    glossaryPageView.formatCurateScheduleLine as (input: {
      enabled: boolean;
      frequency: "daily" | "interval" | "manual";
      intervalHours?: number;
      nextRunAt?: string;
      en: boolean;
      now?: number;
    }) => { text: string; title?: string }
  )({
    enabled: true,
    frequency: "interval",
    intervalHours: 6,
    nextRunAt: nextDay,
    en: false,
    now,
  });
  assert.equal(interval.text, `每 6 小时 · 下次：${nextDayAbs} · 只在有新缓存时运行`);

  const noNext = (
    glossaryPageView.formatCurateScheduleLine as (input: {
      enabled: boolean;
      frequency: "daily" | "interval" | "manual";
      intervalHours?: number;
      nextRunAt?: string;
      en: boolean;
      now?: number;
    }) => { text: string; title?: string }
  )({
    enabled: true,
    frequency: "daily",
    en: false,
    now,
  });
  assert.equal(noNext.text, "每天 · 只在有新缓存时运行");
});

test("WL-E6 #6: TermsTable tooltip uses fullwidth parentheses for Chinese copy", () => {
  const tableSrc = readGlossaryFile("TermsTable.tsx");
  assert.doesNotMatch(tableSrc, /\(\$\{en\s*\?\s*"click to edit"\s*:\s*"点击编辑"\}\)/);
  assert.match(tableSrc, /（点击编辑）/);
});
