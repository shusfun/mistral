import { formatDuration } from "@shared/design-system/format";
import { formatStoreCount, type TranslateInputStats } from "../../translate-input";
import type { StreamSegmentItem } from "../../translate-stream";
import type { ImageOverlay } from "../../components/ImageTranslation";
import type { ChannelView } from "../../llm-types";
import type { TranslationStoreStatus } from "../../types";

export type TranslateMode = "text" | "image";
export type TranslateRouting = "" | "local-only" | "cloud-only";
export type ResultDisplayMode = "bilingual" | "translation";
export type TranslatePrimaryAction = "translate" | "install-ocr";

export interface CropBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface NormalizedCropRect {
  nx0: number;
  ny0: number;
  nx1: number;
  ny1: number;
}

export interface StageProgress {
  state: string;
  stage?: string;
  elapsed_ms?: number;
  estimated_ms?: number;
}

export interface LoadedImage {
  src: string;
  aspect: number;
  naturalWidth: number;
  trace: string;
  decoded: HTMLImageElement;
}

export const FULL_IMAGE_CROP: NormalizedCropRect = { nx0: 0, ny0: 0, nx1: 1, ny1: 1 };
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 32 * 1024 * 1024;
export const MAX_OCR_SIDE = 4096;

export interface OcrNoticeInput {
  mode: TranslateMode;
  ocrInstalled: boolean;
  ocrInstalling?: boolean;
  ocrError?: string | null;
  opState?: string;
}

/** Whether to show the local OCR install/status notice (only in image mode). */
export function shouldShowOcrNotice({
  mode,
  ocrInstalled,
  ocrInstalling,
  ocrError,
  opState,
}: OcrNoticeInput): boolean {
  if (mode !== "image") return false;
  return (
    !ocrInstalled ||
    Boolean(ocrInstalling) ||
    Boolean(ocrError) ||
    opState === "failed" ||
    opState === "interrupted" ||
    opState === "cancelled"
  );
}

/** Ensures only a single solid primary action competes for attention in each view. */
export function pickTranslatePrimaryAction({
  mode,
  ocrInstalled,
}: {
  mode: TranslateMode;
  ocrInstalled: boolean;
}): TranslatePrimaryAction {
  if (mode === "image" && !ocrInstalled) return "install-ocr";
  return "translate";
}

function isEn(lang?: string | null): boolean {
  return lang === "en" || lang === "en-US";
}

export function formatEngineOptionLabel(
  routing: TranslateRouting,
  lang?: string | null,
): string {
  const en = isEn(lang);
  if (routing === "cloud-only") return en ? "Cloud only" : "只用云端";
  if (routing === "local-only") return en ? "Local only" : "只用本地";
  return en ? "Auto (route order)" : "自动（按渠道顺序）";
}

export function formatEngineLabel(
  routing: TranslateRouting,
  lang?: string | null,
): string {
  const en = isEn(lang);
  const value = formatEngineOptionLabel(routing, lang);
  return en ? `Engine: ${value}` : `引擎：${value}`;
}

export function formatSegmentSourceLabel(
  seg: StreamSegmentItem,
  uiLang: "zh-CN" | "en",
  channels?: ReadonlyArray<Pick<ChannelView, "id" | "label">>,
): string {
  const en = isEn(uiLang);
  if (seg.source_kind === "verbatim" || seg.channel === "verbatim") {
    return en ? "Code" : "代码";
  }
  if (seg.source_kind === "user" || seg.channel === "revision") {
    return en ? "Manual revision" : "人工修订";
  }
  if (seg.source_kind?.startsWith("pack:") || seg.channel === "dictionary") {
    return en ? "Dict" : "词库";
  }
  if (seg.source_kind === "term") {
    return en ? "Term" : "术语";
  }
  if (
    seg.channel === "cache" ||
    seg.source_kind === "cache" ||
    seg.source_kind === "cache-template"
  ) {
    return en ? "Cache" : "缓存";
  }
  if (seg.route_id && channels?.length) {
    const matched = channels.find((ch) => ch.id === seg.route_id);
    if (matched?.label?.trim()) return matched.label.trim();
  }
  switch (seg.channel) {
    case "local":
      return en ? "Local" : "本地";
    case "cloud":
      return en ? "Cloud" : "云端";
    default:
      return seg.channel || (en ? "Unknown" : "未知");
  }
}

export function formatStageHint(elapsedMs: number, uiLang: "zh-CN" | "en"): string {
  const en = isEn(uiLang);
  const duration = formatDuration(elapsedMs, uiLang);
  return en ? `Starting local model… ${duration}` : `正在启动本地模型… ${duration}`;
}

export function formatOcrDuration(ocrMs: number, uiLang: "zh-CN" | "en"): string {
  return `OCR ${formatDuration(ocrMs, uiLang)}`;
}

export function formatLimitSummaryText(
  inputStats: TranslateInputStats,
  store: TranslationStoreStatus | undefined,
  uiLang: "zh-CN" | "en",
): string {
  const en = isEn(uiLang);
  if (inputStats.segments.length === 0) {
    const fmt = (value: number | null | undefined, zhUnit: string) => {
      const label = formatStoreCount(value, uiLang);
      if (label === "未知" || label === "Unknown") return label;
      return en ? label : `${label} ${zhUnit}`;
    };
    return en
      ? `Store: dict ${fmt(store?.pack_entries, "条")} · rev ${fmt(store?.revisions, "条")} · cache ${fmt(store?.model_entries, "条")}`
      : `词库 ${fmt(store?.pack_entries, "条")} · 修订 ${fmt(store?.revisions, "条")} · 缓存 ${fmt(store?.model_entries, "条")}`;
  }
  const segPart =
    inputStats.nearLimit.segments || inputStats.exceeded.segments
      ? en
        ? `${inputStats.segmentCount}/${inputStats.limits.max_segments} seg`
        : `${inputStats.segmentCount}/${inputStats.limits.max_segments} 段`
      : en
        ? `${inputStats.segmentCount} seg`
        : `${inputStats.segmentCount} 段`;
  const charPart =
    inputStats.nearLimit.totalChars || inputStats.exceeded.totalChars
      ? en
        ? `${inputStats.totalChars}/${inputStats.limits.max_total_chars} chars`
        : `${inputStats.totalChars}/${inputStats.limits.max_total_chars} 字`
      : en
        ? `${inputStats.totalChars} chars`
        : `${inputStats.totalChars} 字`;
  const singlePart =
    inputStats.nearLimit.segmentChars || inputStats.exceeded.segmentChars
      ? en
        ? ` · max seg ${inputStats.maxSegmentChars}/${inputStats.limits.max_segment_chars}`
        : ` · 单段 ${inputStats.maxSegmentChars}/${inputStats.limits.max_segment_chars} 字`
      : "";
  const codePart =
    inputStats.verbatimCount > 0
      ? en
        ? ` · ${inputStats.verbatimCount} code`
        : ` · ${inputStats.verbatimCount} 段代码`
      : "";
  return `${segPart} · ${charPart}${singlePart}${codePart}`;
}

export function formatLimitErrorText(
  inputStats: TranslateInputStats,
  uiLang: "zh-CN" | "en",
): string {
  if (!inputStats.exceeded.any) return "";
  const en = isEn(uiLang);
  const reasons: string[] = [];
  if (inputStats.exceeded.segments) {
    reasons.push(
      en
        ? `too many segments (limit ${inputStats.limits.max_segments})`
        : `超过段数上限（最多 ${inputStats.limits.max_segments} 段）`,
    );
  }
  if (inputStats.exceeded.segmentChars) {
    const idx = inputStats.exceededSegmentIndex + 1;
    reasons.push(
      en
        ? `segment #${idx} exceeds ${inputStats.limits.max_segment_chars} chars`
        : `第 ${idx} 段超过单段字数上限（最多 ${inputStats.limits.max_segment_chars} 字）`,
    );
  }
  if (inputStats.exceeded.totalChars) {
    reasons.push(
      en
        ? `exceeds total limit (${inputStats.limits.max_total_chars} chars)`
        : `超过总字数上限（最多 ${inputStats.limits.max_total_chars} 字）`,
    );
  }
  return reasons.join(en ? "; " : "；");
}

function validNormBox(b: unknown): b is [number, number, number, number] {
  return (
    Array.isArray(b) &&
    b.length === 4 &&
    b.every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1) &&
    b[2] > b[0] &&
    b[3] > b[1]
  );
}

export function buildImageOverlays(
  segments: ReadonlyArray<StreamSegmentItem>,
  crop: NormalizedCropRect,
): ImageOverlay[] {
  const { nx0, ny0, nx1, ny1 } = crop;
  const mapNormPoint = (x: number, y: number): [number, number] => [
    nx0 + x * (nx1 - nx0),
    ny0 + y * (ny1 - ny0),
  ];
  const out: ImageOverlay[] = [];
  for (const { box, lines, source, raw_source, translation, source_kind, channel } of segments) {
    if (
      source_kind === "verbatim" ||
      channel === "verbatim" ||
      !translation ||
      !validNormBox(box)
    ) {
      continue;
    }
    const mappedLines = Array.isArray(lines)
      ? lines
          .filter((ln) => ln && validNormBox(ln.box))
          .map((ln) => {
            const p0 = mapNormPoint(ln.box[0], ln.box[1]);
            const p1 = mapNormPoint(ln.box[2], ln.box[3]);
            const mapped: NonNullable<ImageOverlay["lines"]>[number] = {
              box: [p0[0], p0[1], p1[0], p1[1]],
            };
            if (
              Array.isArray(ln.quad) &&
              ln.quad.length === 4 &&
              ln.quad.every(
                (pt) =>
                  Array.isArray(pt) &&
                  pt.length === 2 &&
                  Number.isFinite(pt[0]) &&
                  Number.isFinite(pt[1]) &&
                  pt[0] >= 0 &&
                  pt[0] <= 1 &&
                  pt[1] >= 0 &&
                  pt[1] <= 1,
              )
            ) {
              mapped.quad = [
                mapNormPoint(ln.quad[0][0], ln.quad[0][1]),
                mapNormPoint(ln.quad[1][0], ln.quad[1][1]),
                mapNormPoint(ln.quad[2][0], ln.quad[2][1]),
                mapNormPoint(ln.quad[3][0], ln.quad[3][1]),
              ];
            }
            if (typeof ln.angle === "number" && Number.isFinite(ln.angle) && ln.angle !== 0) {
              mapped.angle = ln.angle;
            }
            return mapped;
          })
      : undefined;
    out.push({
      box: [
        nx0 + box[0] * (nx1 - nx0),
        ny0 + box[1] * (ny1 - ny0),
        nx0 + box[2] * (nx1 - nx0),
        ny0 + box[3] * (ny1 - ny0),
      ],
      lines: mappedLines && mappedLines.length > 0 ? mappedLines : undefined,
      text: translation,
      sourceLines: Math.max(
        1,
        (raw_source || source).split(/\r\n?|\n/).filter((line) => line.trim()).length,
      ),
    });
  }
  return out;
}
