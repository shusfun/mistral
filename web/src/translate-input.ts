import { rebuildParagraphs, type RebuiltParagraph } from "@shared/paragraph-rebuild";
import sharedRules from "@shared/translation-rules.json";
import type { OverlayLineGeom } from "./image-overlay-color";

export interface TranslateLimits {
  max_segments: number;
  max_segment_chars: number;
  max_total_chars: number;
}

export const DEFAULT_TRANSLATE_LIMITS: TranslateLimits = {
  max_segments: 256,
  max_segment_chars: 8000,
  max_total_chars: 64000,
};

export const SHORT_TEXT_MAX_CHARS = 120;
export const HISTORY_MAX_ENTRIES = 5;

export interface TranslateInputStats {
  segments: RebuiltParagraph[];
  segmentCount: number;
  verbatimCount: number;
  maxSegmentChars: number;
  totalChars: number;
  rawChars: number;
  isShortText: boolean;
  exceededSegmentIndex: number;
  limits: TranslateLimits;
  nearLimit: {
    segments: boolean;
    segmentChars: boolean;
    totalChars: boolean;
    any: boolean;
  };
  exceeded: {
    segments: boolean;
    segmentChars: boolean;
    totalChars: boolean;
    any: boolean;
  };
  canSubmit: boolean;
}

export interface TranslatedSnapshot {
  text: string;
  targetLang: string;
  routing: string;
  model: string;
  preserveLines: boolean;
}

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

export interface TranslationHistoryEntry {
  id: string;
  source: string;
  translation: string;
  targetLang: string;
  detectedSourceLang?: string;
  segmentCount: number;
  /** 每段译文，按段落下标对齐；用来恢复时不靠空行拆分（围栏代码里本身就有空行） */
  segmentTranslations?: string[];
  timestamp: number;
}

function positiveInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.floor(value);
}

export function normalizeLimits(raw?: Partial<TranslateLimits> | null): TranslateLimits {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_TRANSLATE_LIMITS };
  }
  return {
    max_segments: positiveInt(raw.max_segments, DEFAULT_TRANSLATE_LIMITS.max_segments),
    max_segment_chars: positiveInt(raw.max_segment_chars, DEFAULT_TRANSLATE_LIMITS.max_segment_chars),
    max_total_chars: positiveInt(raw.max_total_chars, DEFAULT_TRANSLATE_LIMITS.max_total_chars),
  };
}

export function countCodePoints(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

function isNearLimit(value: number, limit: number): boolean {
  return value > 0 && value * 5 >= limit * 4;
}

export function evaluateTranslateInput(
  text: string,
  options?: { preserveLines?: boolean; limits?: Partial<TranslateLimits> | null },
): TranslateInputStats {
  const limits = normalizeLimits(options?.limits);
  const rawChars = countCodePoints(text);
  const segments = text.trim()
    ? rebuildParagraphs(text, { preserveLineBreaks: options?.preserveLines })
    : [];

  // Verbatim fenced code blocks are never routed, billed, or cached, so exclude them from limits (matches backend translate.go).
  let segmentCount = 0;
  let verbatimCount = 0;
  let maxSegmentChars = 0;
  let totalChars = 0;
  let exceededSegmentIndex = -1;

  for (let i = 0; i < segments.length; i++) {
    if (segments[i].verbatim) {
      verbatimCount++;
      continue;
    }
    segmentCount++;
    const len = countCodePoints(segments[i].merged);
    if (len > maxSegmentChars) maxSegmentChars = len;
    totalChars += len;
    if (exceededSegmentIndex < 0 && len > limits.max_segment_chars) {
      exceededSegmentIndex = i;
    }
  }

  const nearSegments = isNearLimit(segmentCount, limits.max_segments);
  const nearSegmentChars = isNearLimit(maxSegmentChars, limits.max_segment_chars);
  const nearTotalChars = isNearLimit(totalChars, limits.max_total_chars);

  const overSegments = segmentCount > limits.max_segments;
  const overSegmentChars = maxSegmentChars > limits.max_segment_chars;
  const overTotalChars = totalChars > limits.max_total_chars;

  const anyExceeded = overSegments || overSegmentChars || overTotalChars;
  const isShortText =
    verbatimCount === 0 && segmentCount === 1 && totalChars <= SHORT_TEXT_MAX_CHARS;

  return {
    segments,
    segmentCount,
    verbatimCount,
    maxSegmentChars,
    totalChars,
    rawChars,
    isShortText,
    exceededSegmentIndex,
    limits,
    nearLimit: {
      segments: nearSegments,
      segmentChars: nearSegmentChars,
      totalChars: nearTotalChars,
      any: nearSegments || nearSegmentChars || nearTotalChars,
    },
    exceeded: {
      segments: overSegments,
      segmentChars: overSegmentChars,
      totalChars: overTotalChars,
      any: anyExceeded,
    },
    canSubmit: segments.length > 0 && !anyExceeded,
  };
}

export interface StaleCheckState {
  translating?: boolean;
  cancelled?: boolean;
  hasCompleted?: boolean;
}

export function isTranslationStale(
  current: TranslatedSnapshot,
  snapshot: TranslatedSnapshot | null,
  state?: StaleCheckState,
): boolean {
  if (!snapshot) return false;
  if (state?.translating || state?.cancelled) return false;
  if (state && state.hasCompleted === false) return false;
  return (
    current.text !== snapshot.text ||
    current.targetLang !== snapshot.targetLang ||
    current.routing !== snapshot.routing ||
    current.model !== snapshot.model ||
    current.preserveLines !== snapshot.preserveLines
  );
}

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

export function pushTranslationHistory(
  list: TranslationHistoryEntry[],
  entry: TranslationHistoryEntry,
  max = HISTORY_MAX_ENTRIES,
): TranslationHistoryEntry[] {
  if (!entry.source.trim() || !entry.translation.trim() || max <= 0) {
    return list;
  }
  const filtered = list.filter(
    (item) => !(item.source === entry.source && item.targetLang === entry.targetLang),
  );
  return [entry, ...filtered].slice(0, max);
}

const EXTRA_LANG_LABELS: Record<string, { zh: string; en: string }> = {
  zh: { zh: "中文", en: "Chinese" },
  "zh-cn": { zh: "简体中文", en: "Simplified Chinese" },
  "zh-hans": { zh: "简体中文", en: "Simplified Chinese" },
  "zh-tw": { zh: "繁体中文", en: "Traditional Chinese" },
  "zh-hant": { zh: "繁体中文", en: "Traditional Chinese" },
  en: { zh: "英语", en: "English" },
  ja: { zh: "日语", en: "Japanese" },
  ko: { zh: "韩语", en: "Korean" },
  fr: { zh: "法语", en: "French" },
  de: { zh: "德语", en: "German" },
  es: { zh: "西班牙语", en: "Spanish" },
  ru: { zh: "俄语", en: "Russian" },
  pt: { zh: "葡萄牙语", en: "Portuguese" },
  it: { zh: "意大利语", en: "Italian" },
  ar: { zh: "阿拉伯语", en: "Arabic" },
  vi: { zh: "越南语", en: "Vietnamese" },
  th: { zh: "泰语", en: "Thai" },
};

function langLabelFor(code: string, uiLang: "zh-CN" | "en"): string | null {
  const lower = code.trim().toLowerCase();
  if (!lower || lower === "auto" || lower === "*") return null;
  const exact = EXTRA_LANG_LABELS[lower];
  if (exact) return uiLang === "en" ? exact.en : exact.zh;
  const primary = lower.split("-")[0];
  const base = EXTRA_LANG_LABELS[primary];
  if (base) return uiLang === "en" ? base.en : base.zh;
  const fromRules = sharedRules.targetLanguages.find(
    (item) => item.code.toLowerCase() === lower || item.code.toLowerCase() === primary,
  );
  if (fromRules) return uiLang === "en" ? fromRules.enLabel : fromRules.zhLabel;
  return code.trim();
}

export function normalizeDetectedSourceLang(code?: string | null): string | undefined {
  if (typeof code !== "string") return undefined;
  const normalized = code.trim().toLowerCase();
  if (!normalized || normalized === "auto" || normalized === "*") return undefined;
  return normalized;
}

export function resolveDetectedSourceLang(
  sourceLang: string | undefined,
  backendDetected?: string | null,
  fallbackDetected?: string | null,
): string | undefined {
  const src = (sourceLang || "auto").trim().toLowerCase();
  if (src && src !== "auto") return undefined;
  return (
    normalizeDetectedSourceLang(backendDetected) ??
    normalizeDetectedSourceLang(fallbackDetected)
  );
}

export function formatDetectedSourceLabel(
  detectedLang: string | undefined,
  uiLang: "zh-CN" | "en",
): string {
  const label = detectedLang ? langLabelFor(detectedLang, uiLang) : null;
  if (!label) {
    return uiLang === "en" ? "Auto" : "自动检测";
  }
  return uiLang === "en" ? `Auto (${label})` : `自动（${label}）`;
}

export function normalizeSwappableLang(detectedLang?: string): string | null {
  if (!detectedLang) return null;
  const lower = detectedLang.trim().toLowerCase();
  if (!lower || lower === "auto" || lower === "*") return null;

  const valid = new Set(sharedRules.targetLanguages.map((item) => item.code));
  if (lower === "zh" || lower.startsWith("zh-cn") || lower.startsWith("zh-hans") || lower.startsWith("zh-sg")) {
    return valid.has("zh-CN") ? "zh-CN" : null;
  }
  if (lower.startsWith("zh-tw") || lower.startsWith("zh-hant") || lower.startsWith("zh-hk")) {
    return valid.has("zh-TW") ? "zh-TW" : null;
  }
  const exactRule = sharedRules.targetLanguages.find((item) => item.code.toLowerCase() === lower);
  if (exactRule) return exactRule.code;
  const primary = lower.split("-")[0];
  const primaryRule = sharedRules.targetLanguages.find(
    (item) => item.code.toLowerCase().split("-")[0] === primary,
  );
  return primaryRule ? primaryRule.code : null;
}

let streamSeq = 0;

export function createStreamId(): string {
  streamSeq = (streamSeq + 1) % 1000000;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `tw-${crypto.randomUUID()}`.slice(0, 64);
  }
  return `tw-${Date.now().toString(36)}-${streamSeq}-${Math.random().toString(36).slice(2, 10)}`.slice(0, 64);
}

const RETRYABLE_WARNING_ERROR_CODES = new Set([
  "cloud_rate_limited",
  "rate_limited",
  "http_429",
  "timeout",
  "cloud_connection_failed",
  "engine_connection_failed",
  "http_502",
  "http_503",
  "http_504",
]);

export function isRetryableWarningError(code?: string | null): boolean {
  if (!code || typeof code !== "string") return false;
  const normalized = code.trim().toLowerCase();
  if (!normalized) return false;
  return RETRYABLE_WARNING_ERROR_CODES.has(normalized);
}

export function isRateLimitError(code?: string | null): boolean {
  if (!code || typeof code !== "string") return false;
  const normalized = code.trim().toLowerCase();
  return (
    normalized === "cloud_rate_limited" ||
    normalized === "rate_limited" ||
    normalized === "http_429"
  );
}

export function formatRemainingSeconds(
  deadlineMs: number | undefined,
  nowMs: number,
): number {
  if (typeof deadlineMs !== "number" || !Number.isFinite(deadlineMs)) return 0;
  if (!Number.isFinite(nowMs)) return 0;
  return Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000));
}

const NO_AVAILABLE_SOURCE_ERROR_CODES = new Set([
  "install_engine_and_model_first",
  "engine_missing",
  "model_not_installed",
  "no_available_route",
  "local_route_disabled",
  "cloud_not_configured",
]);

export function isNoAvailableSourceError(code?: string | null): boolean {
  if (!code || typeof code !== "string") return false;
  const normalized = code.trim().toLowerCase();
  if (!normalized) return false;
  return NO_AVAILABLE_SOURCE_ERROR_CODES.has(normalized);
}

export type NoSourceAction = "models" | "channels";

export interface GpuDetectionHint {
  cuda?: boolean;
  metal?: boolean;
  gpus?: string[];
  gpu_details?: Array<{ name?: string }>;
}

export function hasDetectedGpu(
  deviceInfo?: GpuDetectionHint | null,
  selectedBackend?: string | null,
): boolean {
  if (deviceInfo) {
    if (deviceInfo.cuda || deviceInfo.metal) return true;
    if (Array.isArray(deviceInfo.gpu_details) && deviceInfo.gpu_details.length > 0) return true;
    if (Array.isArray(deviceInfo.gpus) && deviceInfo.gpus.some((g) => Boolean(g && g.trim()))) return true;
    return false;
  }
  const backend = (selectedBackend || "").trim().toLowerCase();
  return backend === "cuda" || backend === "metal";
}

export function pickPrimaryNoSourceAction(
  deviceInfo?: GpuDetectionHint | null,
  selectedBackend?: string | null,
): NoSourceAction {
  return hasDetectedGpu(deviceInfo, selectedBackend) ? "models" : "channels";
}

export function formatOcrSizeLabel(
  downloadBytes: number | null | undefined,
  uiLang: "zh-CN" | "en",
  formatBytesFn: (bytes: number, lang: "zh-CN" | "en") => string,
  options?: { estimated?: boolean },
): string {
  if (typeof downloadBytes !== "number" || !Number.isFinite(downloadBytes) || downloadBytes <= 0) {
    return uiLang === "en" ? "size unknown" : "大小未知";
  }
  const estimated = options?.estimated ?? true;
  if (!estimated) {
    return formatBytesFn(downloadBytes, uiLang);
  }
  const mib = 1024 * 1024;
  if (downloadBytes >= mib) {
    const roundedMiB = Math.round(downloadBytes / mib);
    return uiLang === "en" ? `~${roundedMiB} MiB` : `约 ${roundedMiB} MiB`;
  }
  return uiLang === "en"
    ? `~${formatBytesFn(downloadBytes, uiLang)}`
    : `约 ${formatBytesFn(downloadBytes, uiLang)}`;
}

export function formatStoreCount(
  value: number | null | undefined,
  uiLang: "zh-CN" | "en",
): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return uiLang === "en" ? "Unknown" : "未知";
  }
  return String(Math.floor(value));
}

export function computeEffectiveOverlayScale(
  stageWidth: number,
  naturalWidth: number | undefined,
  referenceScale = 1,
): number {
  const safeRef = Number.isFinite(referenceScale) && referenceScale > 0 ? referenceScale : 1;
  const safeStage = Number.isFinite(stageWidth) && stageWidth > 0 ? stageWidth : 0;
  const safeNatural =
    typeof naturalWidth === "number" && Number.isFinite(naturalWidth) && naturalWidth > 0
      ? naturalWidth
      : 0;
  const displayScale = safeStage > 0 && safeNatural > 0 ? Math.min(1, safeStage / safeNatural) : 1;
  return displayScale * safeRef;
}

export function computeOverlayMinFontPx(
  estimatedSourcePx: number,
  stageWidth: number,
  naturalWidth: number | undefined,
  referenceScale = 1,
  minFontRatio = 0.7,
  minFontPx = 10,
): number {
  const safeEstimated = Number.isFinite(estimatedSourcePx) && estimatedSourcePx > 0 ? estimatedSourcePx : 0;
  const effectiveScale = computeEffectiveOverlayScale(stageWidth, naturalWidth, referenceScale);
  return Math.max(safeEstimated * minFontRatio, Math.max(4, minFontPx * effectiveScale));
}
