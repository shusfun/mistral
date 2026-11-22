import assert from "node:assert/strict";
import test from "node:test";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { rebuildPdfParagraphs } from "../src/pdf-app/paragraphs";

function line(str: string, y: number, x = 60, height = 16): TextItem {
  return {
    str,
    dir: "ltr",
    transform: [height, 0, 0, height, x, y],
    width: str.length * (height / 2),
    height,
    fontName: "fixture",
    hasEOL: true,
  };
}

test("PDF wraps use the shared paragraph rules at the font's line spacing", () => {
  assert.deepEqual(
    rebuildPdfParagraphs([
      line("The international airport opens", 730),
      line("at six in the morning.", 711),
      line("1. First item", 674),
      line("2. Second item", 655),
      line("This word was hyphen-", 610),
      line("ated across a line.", 591),
      line("当地博物馆的开放日期和营业时间", 730, 400),
      line("以当地为准。", 711, 400),
    ]),
    [
      "The international airport opens at six in the morning.",
      "1. First item",
      "2. Second item",
      "This word was hyphenated across a line.",
      "当地博物馆的开放日期和营业时间以当地为准。",
    ],
  );
});

test("PDF text fragments preserve adjacent glyphs and encoded spaces", () => {
  assert.deepEqual(
    rebuildPdfParagraphs([
      { ...line("inter", 730), hasEOL: false },
      { ...line("national", 730, 100), hasEOL: false },
      { ...line(" ", 730, 164), hasEOL: false, height: 0 },
      line("airport", 730, 168),
    ]),
    ["international airport"],
  );
});
