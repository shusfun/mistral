import { PLACEHOLDER_PATTERN_SOURCE, SPLIT_LIMIT } from "./model-profile";

export interface TranslationLimits {
  max_segments: number;
  max_segment_chars: number;
  max_total_chars: number;
}

export const DEFAULT_TRANSLATION_LIMITS: TranslationLimits = {
  max_segments: 256,
  max_segment_chars: 8000,
  max_total_chars: 64000,
};

export function unicodeLength(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < value.length &&
      value.charCodeAt(i + 1) >= 0xdc00 &&
      value.charCodeAt(i + 1) <= 0xdfff
    ) {
      i++;
    }
    count++;
  }
  return count;
}

export function normalizeLimits(raw: unknown): TranslationLimits {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_TRANSLATION_LIMITS };
  const obj = raw as Record<string, unknown>;
  const pick = (key: keyof TranslationLimits) => {
    const v = obj[key];
    return typeof v === "number" && Number.isInteger(v) && v > 0
      ? v
      : DEFAULT_TRANSLATION_LIMITS[key];
  };
  return {
    max_segments: pick("max_segments"),
    max_segment_chars: pick("max_segment_chars"),
    max_total_chars: pick("max_total_chars"),
  };
}

// Advance at most `maxChars` Unicode code points from `start`, returning the UTF-16 end index.
function advanceCodePoints(
  source: string,
  start: number,
  maxChars: number,
): number {
  let i = start;
  let seen = 0;
  while (i < source.length && seen < maxChars) {
    const code = source.charCodeAt(i);
    if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < source.length &&
      source.charCodeAt(i + 1) >= 0xdc00 &&
      source.charCodeAt(i + 1) <= 0xdfff
    ) {
      i += 2;
    } else {
      i += 1;
    }
    seen++;
  }
  return i;
}

// Preserve every source character, support CJK sentence boundaries without trailing spaces (Q-T12),
// avoid splitting protected placeholders or surrogate pairs (Q-T07), and measure length in Unicode code points (C4).
export function splitSegments(source: string, limit = SPLIT_LIMIT): string[] {
  const safeLimit = Math.max(1, Math.floor(limit) || SPLIT_LIMIT);
  if (unicodeLength(source) <= safeLimit) return [source];
  const placeholderRe = new RegExp(PLACEHOLDER_PATTERN_SOURCE, "g");
  const protectedRanges = [...source.matchAll(placeholderRe)].map((m) => ({
    start: m.index!,
    end: m.index! + m[0].length,
  }));
  const out: string[] = [];
  let start = 0;
  while (start < source.length) {
    const end = advanceCodePoints(source, start, safeLimit);
    if (end >= source.length) {
      out.push(source.slice(start));
      break;
    }
    const candidate = source.slice(start, end);
    const minCutOffset = Math.floor(candidate.length / 3);
    // Prefer sentence boundaries: CJK sentence-end punctuation needs no trailing space;
    // ASCII sentence punctuation requires trailing whitespace or newline.
    const sentence = [
      ...candidate.matchAll(/[。！？；]+[”’」』）】]*|[.!?;]+\s+|\n+/g),
    ].at(-1);
    const clauseOrWord = [
      ...candidate.matchAll(/[，、：]+[”’」』）】]*|\s+/g),
    ].at(-1);
    let cut =
      sentence && sentence.index! > minCutOffset
        ? start + sentence.index! + sentence[0].length
        : clauseOrWord && clauseOrWord.index! > minCutOffset
          ? start + clauseOrWord.index! + clauseOrWord[0].length
          : end;
    const protectedRange = protectedRanges.find(
      (r) => r.start < cut && r.end > cut,
    );
    if (protectedRange) {
      cut =
        protectedRange.start > start
          ? protectedRange.start
          : protectedRange.end;
    }
    if (cut > start && /[\uD800-\uDBFF]/.test(source[cut - 1])) cut--;
    if (cut <= start) cut = end;
    out.push(source.slice(start, cut));
    start = cut;
  }
  return out;
}

export interface ExpandedSegment<T extends { index: number; source: string; priority: number }> {
  segment: T;
  origIndex: number;
  partIndex: number;
  totalParts: number;
}

// Split any segment exceeding `maxSegmentChars` Unicode code points before sending to the manager (E-15 / C4).
export function splitOversizedSegments<
  T extends { index: number; source: string; priority: number },
>(
  segments: T[],
  maxSegmentChars: number,
): {
  expanded: T[];
  mapping: ExpandedSegment<T>[];
  hasSplits: boolean;
} {
  const expanded: T[] = [];
  const mapping: ExpandedSegment<T>[] = [];
  let hasSplits = false;

  for (const seg of segments) {
    if (unicodeLength(seg.source) <= maxSegmentChars) {
      const next = { ...seg, index: expanded.length };
      expanded.push(next);
      mapping.push({
        segment: next,
        origIndex: seg.index,
        partIndex: 0,
        totalParts: 1,
      });
      continue;
    }
    hasSplits = true;
    const parts = splitSegments(seg.source, maxSegmentChars);
    parts.forEach((part, partIndex) => {
      const next = { ...seg, index: expanded.length, source: part };
      expanded.push(next);
      mapping.push({
        segment: next,
        origIndex: seg.index,
        partIndex,
        totalParts: parts.length,
      });
    });
  }

  return { expanded, mapping, hasSplits };
}

// Group expanded segments into batches that respect both `max_segments` and `max_total_chars` (C4).
export function chunkSegmentsByLimits<T extends { source: string }>(
  segments: T[],
  limits: TranslationLimits = DEFAULT_TRANSLATION_LIMITS,
): T[][] {
  const maxSegs = Math.max(1, limits.max_segments);
  const maxTotal = Math.max(1, limits.max_total_chars);
  const batches: T[][] = [];
  let current: T[] = [];
  let chars = 0;
  for (const seg of segments) {
    const len = unicodeLength(seg.source);
    if (
      current.length > 0 &&
      (current.length >= maxSegs || chars + len > maxTotal)
    ) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(seg);
    chars += len;
  }
  if (current.length) batches.push(current);
  return batches;
}
