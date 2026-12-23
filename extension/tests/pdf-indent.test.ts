import assert from "node:assert/strict";
import test from "node:test";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import {
  rebuildPdfParagraphEntries,
  rebuildPdfParagraphs,
} from "../src/pdf-app/paragraphs";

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

test("PDF fenced code blocks preserve leading spaces and tabs verbatim", () => {
  const entries = rebuildPdfParagraphEntries([
    line("Example:", 760),
    line("```js", 741),
    line("  function add(a, b) {", 722),
    line("    return a + b;", 703),
    line("\t// tab indent", 684),
    line("  }", 665),
    line("```", 646),
    line("Done.", 605),
  ]);

  assert.deepEqual(entries, [
    {
      merged: "Example:",
      raw: "Example:",
    },
    {
      merged:
        "```js\n  function add(a, b) {\n    return a + b;\n\t// tab indent\n  }\n```",
      raw: "```js\n  function add(a, b) {\n    return a + b;\n\t// tab indent\n  }\n```",
      verbatim: true,
    },
    {
      merged: "Done.",
      raw: "Done.",
    },
  ]);
});

test("PDF indented list items keep breaks and merge wrapped continuations cleanly", () => {
  const paragraphs = rebuildPdfParagraphs([
    line("Checklist:", 760),
    line("  - First item that wraps", 741),
    line("    onto the next line.", 722),
    line("  - Second item", 703),
  ]);

  assert.deepEqual(paragraphs, [
    "Checklist:",
    "- First item that wraps onto the next line.",
    "- Second item",
  ]);
});

test("PDF indented prose lines and trailing spaces do not add extra spaces on merge", () => {
  const paragraphs = rebuildPdfParagraphs([
    line("  The quick brown fox  ", 760),
    line("  jumps over the lazy dog.", 741),
  ]);

  assert.deepEqual(paragraphs, ["The quick brown fox jumps over the lazy dog."]);
});

test("PDF same-line continuation fragments collapse leading whitespace to one separator", () => {
  const paragraphs = rebuildPdfParagraphs([
    { ...line("```js", 760), hasEOL: true },
    { ...line("  const", 741, 60), hasEOL: false },
    { ...line("  x = 1;", 741, 120), hasEOL: true },
    line("```", 722),
  ]);

  assert.deepEqual(paragraphs, ["```js\n  const x = 1;\n```"]);
});
