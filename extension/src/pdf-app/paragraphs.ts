import {
  rebuildParagraphs,
  type RebuiltParagraph,
} from "@shared/paragraph-rebuild";
import type {
  TextItem,
  TextMarkedContent,
} from "pdfjs-dist/types/src/display/api";

type PdfLine = {
  text: string;
  x: number;
  y: number;
  right: number;
  height: number;
  endsLine: boolean;
  trailingSpace: boolean;
};

export function rebuildPdfParagraphEntries(
  items: (TextItem | TextMarkedContent)[],
): RebuiltParagraph[] {
  const lines: PdfLine[] = [];
  for (const item of items) {
    if (!("str" in item)) continue;
    const previous = lines.at(-1);
    const trimmed = item.str.trim();
    if (!trimmed) {
      if (previous) {
        previous.endsLine ||= item.hasEOL;
        previous.trailingSpace ||= item.str.length > 0;
      }
      continue;
    }
    const [a, b, c, d, x, y] = item.transform;
    if (![a, b, c, d, x, y, item.width, item.height].every(Number.isFinite))
      continue;
    const height = Math.max(
      1,
      item.height || Math.hypot(c, d) || Math.hypot(a, b),
    );
    const trailingSpace = /\s$/.test(item.str);
    if (
      previous &&
      !previous.endsLine &&
      Math.abs(previous.y - y) < 0.3 * Math.min(previous.height, height) &&
      x - previous.right <= 2 * height
    ) {
      const separator =
        previous.trailingSpace ||
        /^\s/.test(item.str) ||
        x - previous.right > 0.15 * height;
      previous.text += (separator ? " " : "") + trimmed;
      previous.right = Math.max(previous.right, x + item.width);
      previous.height = Math.max(previous.height, height);
      previous.endsLine = item.hasEOL;
      previous.trailingSpace = trailingSpace;
    } else {
      lines.push({
        text: item.str.replace(/\s+$/, ""),
        x,
        y,
        right: x + item.width,
        height,
        endsLine: item.hasEOL,
        trailingSpace,
      });
    }
  }

  const input: string[] = [];
  for (const [index, line] of lines.entries()) {
    const previous = lines[index - 1];
    if (previous) {
      const height = Math.min(previous.height, line.height);
      const gap = previous.y - line.y;
      if (
        gap <= 0 ||
        gap > 1.5 * height ||
        Math.abs(line.x - previous.x) > 2 * height
      ) {
        input.push("");
      }
    }
    input.push(line.text);
  }
  return rebuildParagraphs(input.join("\n"));
}

export function rebuildPdfParagraphs(
  items: (TextItem | TextMarkedContent)[],
): string[] {
  return rebuildPdfParagraphEntries(items).map(({ merged }) => merged);
}
