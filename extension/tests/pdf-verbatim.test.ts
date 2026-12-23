import assert from "node:assert/strict";
import test from "node:test";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { rebuildPdfParagraphEntries } from "../src/pdf-app/paragraphs";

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

test("PDF rebuildPdfParagraphEntries keeps fenced code blocks as single verbatim entries", () => {
  const entries = rebuildPdfParagraphEntries([
    line("Intro line one", 760),
    line("continues here.", 741),
    line("```js", 700),
    line("const x = 1;", 681),
    line("return x;", 662),
    line("```", 643),
    line("Outro paragraph.", 602),
  ]);

  assert.deepEqual(entries, [
    {
      merged: "Intro line one continues here.",
      raw: "Intro line one\ncontinues here.",
    },
    {
      merged: "```js\nconst x = 1;\nreturn x;\n```",
      raw: "```js\nconst x = 1;\nreturn x;\n```",
      verbatim: true,
    },
    {
      merged: "Outro paragraph.",
      raw: "Outro paragraph.",
    },
  ]);
});
