import type { RebuiltParagraph } from "@shared/paragraph-rebuild";
import type { OverlayLineGeom } from "./image-overlay-color";
import { normalizeDetectedSourceLang } from "./translate-input";

export type SegmentStatus = "pending" | "loading" | "done" | "error";

export interface StreamSegmentItem {
  index: number;
  source: string;
  raw_source?: string;
  box?: [number, number, number, number];
  lines?: OverlayLineGeom[];
  translation?: string;
  channel?: string;
  route_id?: string;
  source_kind?: string;
  model?: string;
  fallback_reason?: string;
  detected_source_lang?: string;
  error?: string;
  retry_after_seconds?: number;
  status: SegmentStatus;
}

export type StreamEvent =
  | {
      type: "stage";
      state: string;
      stage?: string;
      elapsed_ms?: number;
      estimated_ms?: number;
    }
  | {
      type: "segment";
      index: number;
      translation?: string;
      channel?: "local" | "cloud" | "cache" | "revision" | "dictionary" | string;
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
      completed: number;
      failed: number;
      detected_source_lang?: string;
    };

export function computeSegmentPlan(
  nextParagraphs: RebuiltParagraph[],
  prevSegments: StreamSegmentItem[] | null,
  reuseUnchanged: boolean,
): {
  items: StreamSegmentItem[];
  toTranslate: { index: number; source: string; priority: number }[];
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
  const toTranslate: { index: number; source: string; priority: number }[] = [];
  let unchangedCount = 0;

  for (let i = 0; i < nextParagraphs.length; i++) {
    const para = nextParagraphs[i];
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
  segments: StreamSegmentItem[],
  event: StreamEvent,
): StreamSegmentItem[] {
  if (event.type !== "segment") return segments;
  if (!Number.isInteger(event.index) || event.index < 0 || event.index >= segments.length) {
    return segments;
  }
  const current = segments[event.index];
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
    const detected = normalizeDetectedSourceLang(event.detected_source_lang);
    next[event.index] = {
      ...current,
      translation: event.translation,
      channel: event.channel,
      route_id: event.route_id,
      source_kind: event.source_kind,
      model: event.model,
      fallback_reason: event.fallback_reason,
      detected_source_lang: detected ?? current.detected_source_lang,
      error: undefined,
      retry_after_seconds: undefined,
      status: "done",
    };
    return next;
  }
  return segments;
}

export function parseNdjsonChunk(
  buffer: string,
  chunk: string,
): { lines: string[]; rest: string } {
  const combined = buffer + chunk;
  const lines: string[] = [];
  let cursor = 0;
  while (cursor < combined.length) {
    const nl = combined.indexOf("\n", cursor);
    if (nl < 0) break;
    const rawLine = combined.slice(cursor, nl).trim();
    cursor = nl + 1;
    if (rawLine) lines.push(rawLine);
  }
  return { lines, rest: combined.slice(cursor) };
}

let streamSeq = 0;

export function createStreamId(): string {
  streamSeq = (streamSeq + 1) % 1000000;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `tw-${crypto.randomUUID()}`.slice(0, 64);
  }
  return `tw-${Date.now().toString(36)}-${streamSeq}-${Math.random().toString(36).slice(2, 10)}`.slice(0, 64);
}
