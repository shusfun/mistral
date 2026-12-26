import { feedbackStore, resolveError } from "@shared/design-system";
import { ApiError, api, newTrace, recordUiTrace } from "../../api";
import {
  isNoAvailableSourceError,
  resolveDetectedSourceLang,
  type TranslatedSnapshot,
} from "../../translate-input";
import { createStreamId, type StreamSegmentItem } from "../../translate-stream";
import type { DesktopTranslateResponse } from "../../types";
import {
  FULL_IMAGE_CROP,
  MAX_IMAGE_BYTES,
  MAX_OCR_SIDE,
  type CropBox,
  type LoadedImage,
  type NormalizedCropRect,
  type TranslateRouting,
} from "./helpers";

export interface ImageTranslateOptions {
  useEditedTextOnly?: boolean;
  overridePreserveLines?: boolean;
  overrideText?: string;
  decoded?: HTMLImageElement;
  confirmCloudImage?: boolean;
  previousResult?: DesktopTranslateResponse;
}

export interface PendingCloudConfirm {
  opts?: ImageTranslateOptions;
  textCandidate: string;
  previousResult: DesktopTranslateResponse;
}

export function extractCroppedImage(
  image: LoadedImage | null,
  cropBox: CropBox | null,
  decoded?: HTMLImageElement,
): { base64?: string; normRect: NormalizedCropRect } {
  const imageDataUrl = image?.src;
  if (!imageDataUrl) return { normRect: FULL_IMAGE_CROP };
  const img = decoded ?? image?.decoded;
  if (!img || !img.naturalWidth) throw new ApiError("ocr_failed", 0);
  const crop = decoded ? null : cropBox;
  const normRect = crop
    ? {
        nx0: Math.min(crop.x0, crop.x1),
        ny0: Math.min(crop.y0, crop.y1),
        nx1: Math.max(crop.x0, crop.x1),
        ny1: Math.max(crop.y0, crop.y1),
      }
    : FULL_IMAGE_CROP;
  const width = (normRect.nx1 - normRect.nx0) * img.naturalWidth;
  const height = (normRect.ny1 - normRect.ny0) * img.naturalHeight;
  if (!crop && Math.max(width, height) <= MAX_OCR_SIDE && imageDataUrl.length < MAX_IMAGE_BYTES) {
    return { base64: imageDataUrl, normRect };
  }
  const scale = Math.min(1, MAX_OCR_SIDE / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new ApiError("ocr_failed", 0);
  ctx.drawImage(
    img,
    normRect.nx0 * img.naturalWidth,
    normRect.ny0 * img.naturalHeight,
    width,
    height,
    0,
    0,
    canvas.width,
    canvas.height,
  );
  let base64 = canvas.toDataURL("image/png");
  if (base64.length >= MAX_IMAGE_BYTES) base64 = canvas.toDataURL("image/jpeg", 0.9);
  return { base64, normRect };
}

export async function runImageTranslateRequest({
  opts,
  uiLang,
  en,
  sourceLang,
  sourceText,
  targetLang,
  routing,
  selectedDeployment,
  preserveLines,
  ocrInstalled,
  image,
  cropBox,
  cloudImageConfirmed,
  signal,
  isObsolete,
  onTraceReady,
  onTranslating,
  onSegments,
  onOcrMs,
  onDetectedSourceLang,
  onCropTranslated,
  onSourceTextUpdate,
  onImageViewChange,
  onSnapshot,
  onRetryDeadlinesClear,
  onPendingCloudConfirm,
  onNoSourceError,
  onOcrMissing,
  onRefresh,
}: {
  opts?: ImageTranslateOptions;
  uiLang: "zh-CN" | "en";
  en: boolean;
  sourceLang: string;
  sourceText: string;
  targetLang: string;
  routing: TranslateRouting;
  selectedDeployment: string;
  preserveLines: boolean;
  ocrInstalled: boolean;
  image: LoadedImage | null;
  cropBox: CropBox | null;
  cloudImageConfirmed: boolean;
  signal: AbortSignal;
  isObsolete: () => boolean;
  onTraceReady: (trace: string) => void;
  onTranslating: (value: boolean) => void;
  onSegments: (items: StreamSegmentItem[]) => void;
  onOcrMs: (ms: number | undefined) => void;
  onDetectedSourceLang: (lang: string | undefined) => void;
  onCropTranslated: (rect: NormalizedCropRect) => void;
  onSourceTextUpdate: (nextText: string, rawBackup: string | null) => void;
  onImageViewChange: (view: "original" | "translated") => void;
  onSnapshot: (snap: TranslatedSnapshot) => void;
  onRetryDeadlinesClear: () => void;
  onPendingCloudConfirm: (pending: PendingCloudConfirm | null) => void;
  onNoSourceError: (code: string | null) => void;
  onOcrMissing: () => void;
  onRefresh: () => Promise<void>;
}): Promise<void> {
  const useEditedTextOnly = !!opts?.useEditedTextOnly;
  const nextPreserve = opts?.overridePreserveLines ?? preserveLines;
  const textCandidate = opts?.overrideText ?? sourceText;
  const trace = opts?.decoded && image ? image.trace : newTrace();

  try {
    const cropped = useEditedTextOnly
      ? { base64: undefined, normRect: FULL_IMAGE_CROP }
      : extractCroppedImage(image, cropBox, opts?.decoded);
    const finalImg = cropped.base64;

    if (!finalImg && !textCandidate.trim()) {
      feedbackStore.setBanner("translate", {
        tone: "warning",
        message: en
          ? "Paste text or provide an image/screenshot first."
          : "请先输入或粘贴需要翻译的内容。",
      });
      return;
    }
    if (finalImg && !ocrInstalled) {
      onOcrMissing();
      return;
    }

    const confirmCloud = opts?.confirmCloudImage ?? cloudImageConfirmed;
    feedbackStore.clearBanner("translate");
    onNoSourceError(null);
    onTranslating(true);
    recordUiTrace(trace, "translation.image", "started");

    const res = await api<DesktopTranslateResponse>(
      "/api/v1/translate",
      {
        text: finalImg ? "" : textCandidate,
        image_base64: finalImg || "",
        source_lang: sourceLang || "auto",
        target_lang: targetLang,
        routing,
        model: selectedDeployment,
        preserve_lines: nextPreserve,
        ready_only: false,
        ocr_derived: !!image && useEditedTextOnly,
        confirm_cloud_image: confirmCloud,
      },
      { trace, signal },
    );
    if (isObsolete()) return;

    onTraceReady(trace);
    const previous = opts?.previousResult;
    const mergedSegments = res.segments.map((segment, index) => {
      const earlier = previous?.segments[index];
      return !segment.translation && earlier?.translation && earlier.source === segment.source
        ? earlier
        : segment;
    });
    const nextItems: StreamSegmentItem[] = mergedSegments.map((seg, index) => ({
      index,
      source: seg.source,
      raw_source: seg.raw_source,
      box: seg.box,
      lines: seg.lines,
      translation: seg.translation,
      channel: seg.channel,
      source_kind: seg.source_kind,
      error: seg.error,
      status: seg.translation ? "done" : seg.error ? "error" : "pending",
    }));

    onSegments(nextItems);
    onOcrMs(res.ocr_ms);
    onDetectedSourceLang(
      resolveDetectedSourceLang(
        sourceLang,
        res.detected_source_lang,
        previous?.detected_source_lang,
      ),
    );
    if (finalImg) {
      onCropTranslated(cropped.normRect);
      const nextSrc = nextPreserve
        ? res.ocr_raw_text || res.ocr_text || ""
        : res.ocr_text || "";
      onSourceTextUpdate(nextSrc, res.ocr_raw_text || res.ocr_text || null);
      onImageViewChange("translated");
      onSnapshot({
        text: nextSrc,
        targetLang,
        routing,
        model: selectedDeployment,
        preserveLines: nextPreserve,
      });
    } else {
      if (image) onImageViewChange("original");
      onSnapshot({
        text: textCandidate,
        targetLang,
        routing,
        model: selectedDeployment,
        preserveLines: nextPreserve,
      });
    }

    const firstFailure = mergedSegments.find((segment) => segment.error)?.error;
    onRetryDeadlinesClear();
    if (res.cloud_confirmation_required) {
      onPendingCloudConfirm({ opts, textCandidate, previousResult: res });
    } else if (firstFailure && !mergedSegments.some((segment) => segment.translation)) {
      onPendingCloudConfirm(null);
      feedbackStore.clearBanner("translate");
    } else if (res.fallback_reason) {
      onPendingCloudConfirm(null);
      const fb = resolveError(res.fallback_reason, uiLang);
      feedbackStore.setBanner("translate", {
        tone: "info",
        message: en
          ? `Local model unavailable (${fb.message}); translated via cloud fallback.`
          : `本地模型暂不可用（${fb.message}），已回退云端完成翻译。`,
      });
    } else {
      onPendingCloudConfirm(null);
      feedbackStore.clearBanner("translate");
    }
    void onRefresh().catch(() => {});
  } catch (error) {
    if (!isObsolete()) {
      if (error instanceof ApiError && error.message === "ocr_not_installed") {
        onOcrMissing();
      } else if (error instanceof ApiError && isNoAvailableSourceError(error.message)) {
        feedbackStore.clearBanner("translate");
        onNoSourceError(error.message);
      } else {
        feedbackStore.reportError("translate", error, uiLang);
      }
    }
  } finally {
    if (!isObsolete()) {
      onTranslating(false);
    }
  }
}

export function createImageRequestId(): string {
  return createStreamId();
}
