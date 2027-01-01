import type { OverlayLineGeom } from "../image-overlay/color";

export type SegmentStatus = "pending" | "loading" | "done" | "error";

export interface RebuiltParagraph {
  readonly merged: string;
  readonly raw: string;
  readonly verbatim?: boolean;
}

export interface StreamSegmentItem {
  readonly index: number;
  readonly source: string;
  readonly raw_source?: string;
  readonly box?: [number, number, number, number];
  readonly lines?: OverlayLineGeom[];
  readonly translation?: string;
  readonly channel?: string;
  readonly route_id?: string;
  readonly source_kind?: string;
  readonly model?: string;
  readonly fallback_reason?: string;
  readonly detected_source_lang?: string;
  readonly error?: string;
  readonly retry_after_seconds?: number;
  readonly status: SegmentStatus;
}

export type TranslateStreamEvent =
  | {
      type: "stage";
      state?: string;
      stage?: string;
      elapsed_ms?: number;
      estimated_ms?: number;
    }
  | {
      type: "segment";
      index: number;
      translation?: string;
      channel?: string;
      route_id?: string;
      model?: string;
      source_kind?: string;
      error?: string;
      retry_after_seconds?: number;
      fallback_reason?: string;
      detected_source_lang?: string;
    }
  | {
      type: "done";
      completed?: number;
      failed?: number;
      detected_source_lang?: string;
    };

export interface TranslateLimits {
  readonly max_segments: number;
  readonly max_segment_chars: number;
  readonly max_total_chars: number;
}

export const DEFAULT_TRANSLATE_LIMITS: TranslateLimits = {
  max_segments: 256,
  max_segment_chars: 8000,
  max_total_chars: 64000,
};

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;
const LIST_OR_HEADING_RE = /^(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s+)/;
const SENTENCE_END_RE = /[.!?。！？:：;；]$/;
const CJK_TAIL_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]$/;
const CJK_HEAD_RE = /^[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

export function createSidecarRequestId(prefix = "ms"): string {
  const bytes = new Uint8Array(10);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${hex}`;
}

export function isTranslateStreamEvent(data: unknown): data is TranslateStreamEvent {
  if (!data || typeof data !== "object") return false;
  const kind = Reflect.get(data, "type");
  return kind === "stage" || kind === "segment" || kind === "done";
}

function mergeTwoLines(prev: string, next: string): string {
  const left = prev.trimEnd();
  const right = next.trimStart();
  if (!left) return right;
  if (!right) return left;
  if (left.endsWith("-") && /^[a-z]/.test(right)) {
    return `${left.slice(0, -1)}${right}`;
  }
  if (CJK_TAIL_RE.test(left) && CJK_HEAD_RE.test(right)) {
    return `${left}${right}`;
  }
  return `${left} ${right}`;
}

export function rebuildParagraphs(input: string, preserveLineBreaks = false): RebuiltParagraph[] {
  const normalized = input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const out: RebuiltParagraph[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch && fenceMatch[1]) {
      const markerChar = fenceMatch[1][0] ?? "`";
      const markerLen = fenceMatch[1].length;
      const closeRe = new RegExp(`^\\s{0,3}${markerChar}{${markerLen},}\\s*$`);
      const blockLines: string[] = [line];
      i++;
      while (i < lines.length) {
        const cur = lines[i] ?? "";
        blockLines.push(cur);
        i++;
        if (closeRe.test(cur)) break;
      }
      const rawBlock = blockLines.join("\n");
      out.push({ merged: rawBlock, raw: rawBlock, verbatim: true });
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    if (preserveLineBreaks) {
      const trimmed = line.trim();
      out.push({ merged: trimmed, raw: line });
      i++;
      continue;
    }

    let merged = line.trim();
    const rawLines = [line];
    i++;
    while (i < lines.length) {
      const next = lines[i] ?? "";
      if (!next.trim() || FENCE_RE.test(next)) break;
      const nextTrim = next.trim();
      if (LIST_OR_HEADING_RE.test(nextTrim) || SENTENCE_END_RE.test(merged)) break;
      merged = mergeTwoLines(merged, nextTrim);
      rawLines.push(next);
      i++;
    }
    out.push({ merged, raw: rawLines.join("\n") });
  }
  return out;
}

export function countCodePoints(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

export function evaluateInputLimits(
  text: string,
  preserveLines: boolean,
  limits: TranslateLimits,
): {
  paragraphs: RebuiltParagraph[];
  translatableCount: number;
  totalChars: number;
  maxSegChars: number;
  exceeded: boolean;
} {
  const paragraphs = text.trim() ? rebuildParagraphs(text, preserveLines) : [];
  let translatableCount = 0;
  let totalChars = 0;
  let maxSegChars = 0;
  for (const p of paragraphs) {
    if (p.verbatim) continue;
    translatableCount++;
    const n = countCodePoints(p.merged);
    totalChars += n;
    if (n > maxSegChars) maxSegChars = n;
  }
  const exceeded =
    translatableCount > limits.max_segments ||
    maxSegChars > limits.max_segment_chars ||
    totalChars > limits.max_total_chars;
  return { paragraphs, translatableCount, totalChars, maxSegChars, exceeded };
}

export function computeSegmentPlan(
  paragraphs: RebuiltParagraph[],
  prevSegments: readonly StreamSegmentItem[] | null,
  reuseUnchanged: boolean,
): {
  items: StreamSegmentItem[];
  toTranslate: Array<{ index: number; source: string; priority: number }>;
  unchangedCount: number;
} {
  const pool = new Map<string, StreamSegmentItem[]>();
  if (reuseUnchanged && prevSegments) {
    for (const seg of prevSegments) {
      if (
        seg.status === "done" &&
        seg.translation &&
        seg.source_kind !== "verbatim" &&
        seg.channel !== "verbatim"
      ) {
        const list = pool.get(seg.source);
        if (list) list.push(seg);
        else pool.set(seg.source, [seg]);
      }
    }
  }

  const items: StreamSegmentItem[] = [];
  const toTranslate: Array<{ index: number; source: string; priority: number }> = [];
  let unchangedCount = 0;

  for (let i = 0; i < paragraphs.length; i++) {
    const para = paragraphs[i];
    if (!para) continue;
    if (para.verbatim) {
      items.push({
        index: i,
        source: para.merged,
        raw_source: para.raw || para.merged,
        translation: para.merged,
        channel: "verbatim",
        source_kind: "verbatim",
        status: "done",
      });
      continue;
    }
    const bucket = pool.get(para.merged);
    const reused = bucket?.shift();
    if (reused) {
      unchangedCount++;
      items.push({
        ...reused,
        index: i,
        source: para.merged,
        raw_source: para.raw || para.merged,
        status: "done",
      });
    } else {
      items.push({
        index: i,
        source: para.merged,
        raw_source: para.raw || para.merged,
        status: "loading",
      });
      toTranslate.push({ index: i, source: para.merged, priority: 0 });
    }
  }

  return { items, toTranslate, unchangedCount };
}

export function applyStreamEvent(
  segments: readonly StreamSegmentItem[],
  event: TranslateStreamEvent,
): StreamSegmentItem[] {
  if (event.type !== "segment") return [...segments];
  if (!Number.isInteger(event.index) || event.index < 0 || event.index >= segments.length) {
    return [...segments];
  }
  const current = segments[event.index];
  if (!current) return [...segments];
  const next = segments.slice();
  if (event.error) {
    next[event.index] = {
      ...current,
      translation: undefined,
      error: event.error,
      route_id: event.route_id,
      retry_after_seconds:
        typeof event.retry_after_seconds === "number" && Number.isFinite(event.retry_after_seconds)
          ? event.retry_after_seconds
          : undefined,
      status: "error",
    };
    return next;
  }
  if (typeof event.translation === "string") {
    next[event.index] = {
      ...current,
      translation: event.translation,
      channel: event.channel,
      route_id: event.route_id,
      model: event.model,
      source_kind: event.source_kind,
      fallback_reason: event.fallback_reason,
      detected_source_lang: event.detected_source_lang,
      error: undefined,
      retry_after_seconds: undefined,
      status: "done",
    };
    return next;
  }
  return next;
}
