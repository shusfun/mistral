import { useEffect, useRef, useState } from "preact/hooks";
import {
  confirmAction,
  feedbackStore,
  formatBytes,
  resolveError,
  runTracked,
} from "@shared/design-system";
import { ApiError, api, nativeCommand, newTrace, recordUiTrace } from "../../api";
import {
  exportTranslatedImagePng,
  type ImageOverlay,
  type ImageView,
} from "../../components/ImageTranslation";
import { formatOperationKind } from "../../operation-labels";
import { formatOcrSizeLabel } from "../../translate-input";
import type { OCRStatus, OperationItem } from "../../types";
import {
  FULL_IMAGE_CROP,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_PIXELS,
  type CropBox,
  type LoadedImage,
  type NormalizedCropRect,
} from "./helpers";

export function useTranslateImage({
  uiLang,
  en,
  sourceLang,
  targetLang,
  getDetectedSourceLang,
  ocr,
  ocrOp,
  isOcrInstallBusy,
  pendingScreenshot,
  onClearPendingScreenshot,
  onRefresh,
  onCancelTranslation,
  onResetResults,
  onEnterImageMode,
  onAutoTranslateImage,
}: {
  uiLang: "zh-CN" | "en";
  en: boolean;
  sourceLang?: string;
  targetLang?: string;
  getDetectedSourceLang?: () => string | undefined;
  ocr: OCRStatus;
  ocrOp?: OperationItem;
  isOcrInstallBusy: boolean;
  pendingScreenshot: { src: string; trace?: string } | null;
  onClearPendingScreenshot: () => void;
  onRefresh: () => Promise<void>;
  onCancelTranslation: () => void;
  onResetResults: () => void;
  onEnterImageMode: () => void;
  onAutoTranslateImage: (decoded: HTMLImageElement) => void;
}) {
  const imageLoad = useRef(0);
  const imageTranslationsRef = useRef<ImageOverlay[]>([]);
  const prevOcrOpStateRef = useRef<string | undefined>(undefined);

  const [image, setImage] = useState<LoadedImage | null>(null);
  const [imageView, setImageView] = useState<ImageView>("translated");
  const [cropBox, setCropBox] = useState<CropBox | null>(null);
  const [lastTranslatedCrop, setLastTranslatedCrop] =
    useState<NormalizedCropRect>(FULL_IMAGE_CROP);
  const [exportingImage, setExportingImage] = useState(false);
  const [ocrInstallError, setOcrInstallError] = useState<string | null>(null);

  const resetImageResult = () => {
    onCancelTranslation();
    setCropBox(null);
    setLastTranslatedCrop(FULL_IMAGE_CROP);
    onResetResults();
    setImageView("translated");
  };

  const loadImage = async (read: () => Promise<string | undefined>, trace = newTrace()) => {
    const loadID = ++imageLoad.current;
    onCancelTranslation();
    const started = performance.now();
    recordUiTrace(trace, "image.load", "started");
    try {
      const src = await read();
      if (!src || loadID !== imageLoad.current) {
        recordUiTrace(trace, "image.load", "cancelled", performance.now() - started);
        return;
      }
      if (src.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 128) {
        throw new ApiError("ocr_image_too_large", 0);
      }
      const decoded = new Image();
      decoded.src = src;
      await decoded.decode();
      if (loadID !== imageLoad.current) {
        recordUiTrace(trace, "image.decode", "cancelled", performance.now() - started);
        return;
      }
      if (decoded.naturalWidth * decoded.naturalHeight > MAX_IMAGE_PIXELS) {
        throw new ApiError("ocr_image_too_large", 0);
      }
      resetImageResult();
      onEnterImageMode();
      setImage({
        src,
        aspect: decoded.naturalWidth / decoded.naturalHeight,
        naturalWidth: decoded.naturalWidth,
        trace,
        decoded,
      });
      recordUiTrace(trace, "image.decode", "success", performance.now() - started);
    } catch (error) {
      recordUiTrace(trace, "image.load", "failed", performance.now() - started);
      if (loadID !== imageLoad.current) return;
      feedbackStore.setBanner("translate", {
        tone: "error",
        message:
          error instanceof DOMException
            ? en
              ? "Could not read this image."
              : "无法读取这张图片。"
            : resolveError(error, uiLang).message,
      });
    }
  };

  useEffect(() => {
    if (!pendingScreenshot) return;
    onEnterImageMode();
    void loadImage(async () => pendingScreenshot.src, pendingScreenshot.trace);
    onClearPendingScreenshot();
  }, [pendingScreenshot]);

  useEffect(() => () => {
    imageLoad.current++;
  }, []);

  useEffect(() => {
    if (!image) return;
    if (!ocr.installed) {
      setOcrInstallError(null);
      return;
    }
    onAutoTranslateImage(image.decoded);
  }, [image]);

  useEffect(() => {
    const nextInstalled = Boolean(ocr.installed);
    const prevOpState = prevOcrOpStateRef.current;
    prevOcrOpStateRef.current = ocrOp?.state;

    if (prevOpState === "running" && ocrOp?.state === "success" && !nextInstalled) {
      void onRefresh().catch(() => {});
    }
    if (nextInstalled) {
      setOcrInstallError(null);
    }
  }, [ocr.installed, ocrOp?.state]);

  const readFileAsDataUrl = (file: File) =>
    void loadImage(() => {
      if (file.size > MAX_IMAGE_BYTES) throw new ApiError("ocr_image_too_large", 0);
      return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onload = () =>
          typeof reader.result === "string"
            ? resolve(reader.result)
            : reject(new DOMException());
        reader.readAsDataURL(file);
      });
    });

  const handleCaptureScreen = () =>
    runTracked(
      { key: "translate:capture", scope: "translate", lang: uiLang },
      async () => {
        const trace = newTrace();
        onEnterImageMode();
        await loadImage(
          async () =>
            (await nativeCommand<{ image_base64: string }>("capture-screen", "", trace))
              .image_base64,
          trace,
        );
      },
    );

  const handleInstallOcr = () => {
    if (ocrOp?.state === "running" || isOcrInstallBusy) return;
    return runTracked(
      { key: "translate:ocr-install", scope: "translate", lang: uiLang },
      async () => {
        const sizeLabel = formatOcrSizeLabel(ocr.download_bytes, uiLang, formatBytes, {
          estimated: ocr.download_bytes_estimated ?? true,
        });
        const ok = await confirmAction({
          message: en
            ? `Download and install local RapidOCR (${sizeLabel})?`
            : `确认下载并安装本地离线 OCR 引擎（RapidOCR PP-OCRv4，${sizeLabel}）？`,
          lang: uiLang,
        });
        if (!ok) return;
        setOcrInstallError(null);
        try {
          await api("/api/v1/ocr/install", { source: "translate" });
          await onRefresh();
        } catch (err) {
          if (
            err instanceof ApiError &&
            err.message === "installation_in_progress" &&
            err.conflictKind
          ) {
            const kindLabel = formatOperationKind(err.conflictKind, uiLang);
            setOcrInstallError(
              en
                ? `${kindLabel} is already in progress. Try again when it finishes.`
                : `正在${kindLabel}，完成后再试。`,
            );
          } else {
            setOcrInstallError(resolveError(err, uiLang).message);
          }
        }
      },
    );
  };

  const handleCancelOcr = () => {
    if (!ocrOp || ocrOp.state !== "running") return;
    return runTracked(
      { key: "translate:ocr-cancel", scope: "translate", lang: uiLang },
      async () => {
        try {
          await api("/api/v1/tasks/cancel", { id: ocrOp.id });
          await onRefresh();
        } catch (err) {
          setOcrInstallError(resolveError(err, uiLang).message);
        }
      },
    );
  };

  const handleExportImage = async () => {
    const overlays = imageTranslationsRef.current;
    if (!image || overlays.length === 0 || exportingImage) return;
    setExportingImage(true);
    try {
      await exportTranslatedImagePng(image.src, overlays);
    } catch (err) {
      feedbackStore.setBanner("translate", {
        tone: "error",
        message:
          err instanceof Error && err.message === "image_export_failed"
            ? en
              ? "Could not export the translated image."
              : "无法导出译图 PNG。"
            : resolveError(err, uiLang).message,
      });
    } finally {
      setExportingImage(false);
    }
  };

  const openImagePreview = async () => {
    if (!image) return;
    const rawSource =
      sourceLang && sourceLang.trim().toLowerCase() !== "auto"
        ? sourceLang.trim()
        : getDetectedSourceLang?.()?.trim() || "";
    const rawTarget = targetLang?.trim() || "";
    try {
      await nativeCommand(
        "open-image-preview",
        JSON.stringify({
          src: image.src,
          overlays: imageTranslationsRef.current,
          view: imageView,
          theme: document.documentElement.dataset.theme || "system",
          lang: uiLang,
          ...(rawSource ? { source_lang: rawSource } : {}),
          ...(rawTarget ? { target_lang: rawTarget } : {}),
        }),
        newTrace(),
      );
    } catch {
      feedbackStore.setBanner("translate", {
        tone: "error",
        message: en ? "Could not open the image preview." : "无法打开图片预览。",
      });
    }
  };

  const removeImage = () => {
    imageLoad.current++;
    resetImageResult();
    setImage(null);
  };

  return {
    image,
    imageView,
    setImageView,
    cropBox,
    setCropBox,
    lastTranslatedCrop,
    setLastTranslatedCrop,
    exportingImage,
    ocrInstallError,
    setOcrInstallError,
    readFileAsDataUrl,
    handleCaptureScreen,
    handleInstallOcr,
    handleCancelOcr,
    handleExportImage,
    openImagePreview,
    removeImage,
    syncImageTranslations: (next: ImageOverlay[]) => {
      imageTranslationsRef.current = next;
    },
  };
}
