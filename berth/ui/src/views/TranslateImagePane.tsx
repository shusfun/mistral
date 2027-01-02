import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  ExtBanner,
  ExtButton,
  ExtCallout,
  ExtStageProgressBar,
  ExtToolbar,
  ExtToolbarSpacer,
  type ExtBannerError,
  type ExtensionFilesApi,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import { copyToClipboard, toBannerError, type NotifyToast } from "../helpers";
import type { TranslateFn } from "../i18n";
import { exportTranslatedImagePng, renderTranslatedImageToCanvas } from "../image-overlay/canvas-render";
import {
  ACCEPTED_IMAGE_TYPES,
  FULL_RECT,
  MAX_IMAGE_BYTES,
  buildImageOverlays,
  normalizeCrop,
  prepareImageBlobForOcr,
  type CropRect,
  type NormalizedRect,
} from "../translate/image-helpers";
import type { StatusResponse, TranslateResponse, TranslateSegmentResult } from "../types";
import { TranslateImageStage } from "./TranslateImageStage";
import { TranslateOcrCard } from "./TranslateOcrCard";

export interface TranslateImagePaneProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly status: StatusResponse | null;
  readonly locale: string | undefined;
  readonly files?: ExtensionFilesApi;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly routing: string;
  readonly selectedDeployment: string;
  readonly preserveLines: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onToast?: NotifyToast;
}

export function TranslateImagePane({
  api,
  t,
  status,
  locale,
  files,
  sourceLang,
  targetLang,
  routing,
  selectedDeployment,
  preserveLines,
  onRefresh,
  onToast,
}: TranslateImagePaneProps): ReactNode {
  const [imageSrc, setImageSrc] = useState<string>("");
  const [imageName, setImageName] = useState<string>("");
  const [pickedPath, setPickedPath] = useState<string>("");
  const [crop, setCrop] = useState<CropRect | null>(null);
  const [cropRectUsed, setCropRectUsed] = useState<NormalizedRect>(FULL_RECT);
  const [draggingCrop, setDraggingCrop] = useState<boolean>(false);
  const [dragOver, setDragOver] = useState<boolean>(false);
  const [viewMode, setViewMode] = useState<"original" | "translated">("original");
  const [altPeek, setAltPeek] = useState<boolean>(false);

  const [segments, setSegments] = useState<TranslateSegmentResult[]>([]);
  const [ocrText, setOcrText] = useState<string>("");
  const [ocrMs, setOcrMs] = useState<number>(0);
  const [cloudConfirmNeeded, setCloudConfirmNeeded] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [stageProgress, setStageProgress] = useState<{ loaded: number; total: number } | null>(null);
  const [ocrBusy, setOcrBusy] = useState<boolean>(false);
  const [exporting, setExporting] = useState<boolean>(false);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);

  const ocr = status?.ocr;
  const ocrOp = (status?.operations ?? []).find(
    (op) => op.state === "running" && (op.kind === "ocr_install" || op.asset_kind === "ocr"),
  );

  const revokeObjectUrl = useCallback(() => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
  }, []);

  useEffect(() => () => revokeObjectUrl(), [revokeObjectUrl]);

  const loadLocalBlob = useCallback(
    (blob: Blob, name: string) => {
      if (blob.type && !ACCEPTED_IMAGE_TYPES.has(blob.type)) {
        setBanner({ kind: "business", message: t("translate.imageUnsupportedType") });
        return;
      }
      if (blob.size <= 0 || blob.size > MAX_IMAGE_BYTES) {
        setBanner({ kind: "business", message: t("translate.imageTooLarge") });
        return;
      }
      revokeObjectUrl();
      const nextUrl = URL.createObjectURL(blob);
      objectUrlRef.current = nextUrl;
      setImageSrc(nextUrl);
      setImageName(name);
      setPickedPath("");
      setCrop(null);
      setCropRectUsed(FULL_RECT);
      setSegments([]);
      setOcrText("");
      setOcrMs(0);
      setCloudConfirmNeeded(false);
      setViewMode("original");
      setBanner(null);
    },
    [revokeObjectUrl, t],
  );

  useEffect(() => {
    const onPaste = (ev: ClipboardEvent) => {
      const items = ev.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.kind === "file" && ACCEPTED_IMAGE_TYPES.has(item.type)) {
          const file = item.getAsFile();
          if (file) {
            ev.preventDefault();
            loadLocalBlob(file, file.name || "clipboard.png");
            return;
          }
        }
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Alt") setAltPeek(true);
    };
    const onKeyUp = (ev: KeyboardEvent) => {
      if (ev.key === "Alt") setAltPeek(false);
    };
    window.addEventListener("paste", onPaste);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("paste", onPaste);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [loadLocalBlob]);

  const overlays = useMemo(() => buildImageOverlays(segments, cropRectUsed), [segments, cropRectUsed]);

  useEffect(() => {
    const canvas = overlayCanvasRef.current;
    if (!canvas || !imageSrc || overlays.length === 0 || viewMode !== "translated") return;
    let cancelled = false;
    void renderTranslatedImageToCanvas(imageSrc, overlays, locale)
      .then((rendered) => {
        if (cancelled || !overlayCanvasRef.current) return;
        const target = overlayCanvasRef.current;
        target.width = rendered.width;
        target.height = rendered.height;
        const ctx = target.getContext("2d");
        if (ctx) ctx.drawImage(rendered, 0, 0);
      })
      .catch((err) => {
        if (!cancelled) setBanner(toBannerError(err, t));
      });
    return () => {
      cancelled = true;
    };
  }, [imageSrc, overlays, locale, viewMode, t]);

  const applyResponse = useCallback(
    (res: TranslateResponse, usedRect: NormalizedRect) => {
      setSegments(res.segments ?? []);
      setOcrMs(res.ocr_ms ?? 0);
      setCropRectUsed(usedRect);
      const nextText = preserveLines ? res.ocr_raw_text || res.ocr_text || "" : res.ocr_text || "";
      if (nextText) setOcrText(nextText);
      if (res.image_data_url) {
        revokeObjectUrl();
        setImageSrc(res.image_data_url);
      }
      setCloudConfirmNeeded(Boolean(res.cloud_confirmation_required));
      if ((res.segments ?? []).some((s) => Boolean(s.translation && s.box))) {
        setViewMode("translated");
      }
    },
    [preserveLines, revokeObjectUrl],
  );

  const runTranslateImage = async (opts?: {
    confirmCloud?: boolean;
    pickedFilePath?: string;
    editedOnly?: boolean;
    forcePreview?: boolean;
    ignoreCrop?: boolean;
  }) => {
    if (!opts?.editedOnly && !ocr?.installed) {
      setBanner({ kind: "business", message: t("translate.ocrRequiredHint") });
      return;
    }
    setBusy(true);
    setBanner(null);
    let stagedId: string | null = null;
    try {
      if (opts?.editedOnly) {
        const trimmed = ocrText.trim();
        if (!trimmed) return;
        const res = await api.translate({
          text: trimmed,
          source_lang: sourceLang === "auto" ? undefined : sourceLang,
          target_lang: targetLang,
          routing,
          model: selectedDeployment || undefined,
          preserve_lines: preserveLines,
          ocr_derived: true,
          confirm_cloud_image: opts.confirmCloud ?? Boolean(status?.settings?.cloud_image_confirmed),
        });
        applyResponse(res, cropRectUsed);
        return;
      }

      const directPath = opts?.pickedFilePath ?? pickedPath;
      const effectiveCrop = opts?.ignoreCrop ? null : crop;
      if (directPath && !effectiveCrop) {
        const res = await api.translate({
          image_path: directPath,
          include_image_preview: opts?.forcePreview ? true : !imageSrc,
          source_lang: sourceLang === "auto" ? undefined : sourceLang,
          target_lang: targetLang,
          routing,
          model: selectedDeployment || undefined,
          preserve_lines: preserveLines,
          confirm_cloud_image: opts?.confirmCloud ?? Boolean(status?.settings?.cloud_image_confirmed),
        });
        applyResponse(res, FULL_RECT);
        return;
      }

      if (!imgRef.current || !imageSrc) {
        setBanner({ kind: "business", message: t("translate.imageMissingHint") });
        return;
      }
      if (!files?.stage) {
        setBanner({ kind: "business", message: t("translate.hostFilesUnavailable") });
        return;
      }
      const normRect = normalizeCrop(crop);
      const { blob, ext } = await prepareImageBlobForOcr(imgRef.current, normRect);
      setStageProgress({ loaded: 0, total: blob.size });
      const staged = await files.stage(blob, {
        name: `image${ext}`,
        onProgress: (p) => setStageProgress(p),
      });
      stagedId = staged.stageId;
      setStageProgress(null);

      const res = await api.translate({
        image_path: staged.path,
        source_lang: sourceLang === "auto" ? undefined : sourceLang,
        target_lang: targetLang,
        routing,
        model: selectedDeployment || undefined,
        preserve_lines: preserveLines,
        confirm_cloud_image: opts?.confirmCloud ?? Boolean(status?.settings?.cloud_image_confirmed),
      });
      applyResponse(res, normRect);
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setStageProgress(null);
      if (stagedId && files?.releaseStaged) {
        void files.releaseStaged(stagedId).catch(() => {});
      }
      setBusy(false);
    }
  };

  const handlePickImage = async () => {
    if (!ocr?.installed) {
      setBanner({ kind: "business", message: t("translate.ocrRequiredHint") });
      return;
    }
    if (!files?.pick) {
      setBanner({ kind: "business", message: t("translate.hostFilesUnavailable") });
      return;
    }
    try {
      const picked = await files.pick({
        mode: "file",
        title: t("translate.imagePickBtn"),
        scope: "translate-image",
        filters: [{ displayName: "Images", pattern: "*.png;*.jpg;*.jpeg;*.webp" }],
      });
      const entry = picked.entries[0];
      if (!entry) return;
      if (entry.size <= 0 || entry.size > MAX_IMAGE_BYTES) {
        setBanner({ kind: "business", message: t("translate.imageTooLarge") });
        return;
      }
      revokeObjectUrl();
      setImageSrc("");
      setImageName(entry.name);
      setPickedPath(entry.path);
      setCrop(null);
      setSegments([]);
      setOcrText("");
      setCloudConfirmNeeded(false);
      await runTranslateImage({ pickedFilePath: entry.path, forcePreview: true, ignoreCrop: true });
    } catch (err) {
      setBanner(toBannerError(err, t));
    }
  };

  const handleDrop = (ev: DragEvent<HTMLDivElement>) => {
    ev.preventDefault();
    setDragOver(false);
    const file = ev.dataTransfer.files[0];
    if (file) loadLocalBlob(file, file.name || "dropped.png");
  };

  const handlePointerDown = (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (viewMode !== "original" || !stageRef.current || !imageSrc) return;
    const rect = stageRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
    ev.currentTarget.setPointerCapture?.(ev.pointerId);
    setCrop({ x0: x, y0: y, x1: x, y1: y });
    setDraggingCrop(true);
  };

  const handlePointerMove = (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingCrop || !stageRef.current) return;
    const rect = stageRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
    setCrop((prev) => (prev ? { ...prev, x1: x, y1: y } : null));
  };

  const handlePointerUp = (ev?: ReactPointerEvent<HTMLDivElement>) => {
    if (ev && ev.currentTarget.hasPointerCapture?.(ev.pointerId)) {
      ev.currentTarget.releasePointerCapture?.(ev.pointerId);
    }
    if (!draggingCrop) return;
    setDraggingCrop(false);
    setCrop((prev) => {
      if (!prev) return null;
      const w = Math.abs(prev.x1 - prev.x0);
      const h = Math.abs(prev.y1 - prev.y0);
      return w >= 0.02 && h >= 0.02 ? prev : null;
    });
  };

  const handleExportPng = async () => {
    if (!imageSrc || overlays.length === 0) return;
    setExporting(true);
    try {
      await exportTranslatedImagePng(imageSrc, overlays, `mistral-translated-${Date.now()}.png`, locale);
      onToast?.(t("translate.imageExportDone"), "ok");
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setExporting(false);
    }
  };

  const handleOcrInstall = async () => {
    setOcrBusy(true);
    setBanner(null);
    try {
      await api.ocrInstall();
      onToast?.(t("translate.ocrInstallDone"), "ok");
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setOcrBusy(false);
    }
  };

  const handleOcrDelete = async () => {
    setOcrBusy(true);
    setBanner(null);
    try {
      await api.ocrDelete();
      onToast?.(t("translate.ocrDeleteDone"), "info");
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setOcrBusy(false);
    }
  };

  const translatedText = segments.map((s) => s.translation || "").filter(Boolean).join("\n");
  const normCrop = normalizeCrop(crop);
  const showTranslatedCanvas = viewMode === "translated" && overlays.length > 0 && !altPeek;

  return (
    <div className="ms-stack">
      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />

      <TranslateOcrCard
        t={t}
        ocr={ocr}
        ocrOp={ocrOp}
        ocrBusy={ocrBusy}
        onInstall={() => void handleOcrInstall()}
        onDelete={() => void handleOcrDelete()}
      />

      {cloudConfirmNeeded ? (
        <ExtCallout
          tone="warn"
          title={t("translate.cloudConfirmTitle")}
          actions={
            <ExtButton size="sm" variant="primary" busy={busy} onClick={() => void runTranslateImage({ confirmCloud: true })}>
              {t("translate.cloudConfirmBtn")}
            </ExtButton>
          }
        >
          {t("translate.cloudConfirmBody")}
        </ExtCallout>
      ) : null}

      <div className="ms-card">
        <div
          className={dragOver ? "ms-dropzone ms-dropzone-active" : "ms-dropzone"}
          onDragOver={(ev) => {
            ev.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={handleDrop}
        >
          <ExtToolbar ariaLabel={t("translate.modeImage")}>
            <span className="ms-muted">{imageName || t("translate.imageDropHint")}</span>
            <ExtToolbarSpacer />
            <ExtButton
              size="sm"
              icon="folder"
              variant="secondary"
              disabled={busy || !files?.pick}
              disabledReason={!files?.pick ? t("translate.hostFilesUnavailable") : undefined}
              onClick={() => void handlePickImage()}
            >
              {t("translate.imagePickBtn")}
            </ExtButton>
            {imageSrc || pickedPath ? (
              <ExtButton
                size="md"
                icon="play"
                variant="primary"
                busy={busy}
                disabled={!ocr?.installed}
                disabledReason={!ocr?.installed ? t("translate.ocrRequiredHint") : undefined}
                onClick={() => void runTranslateImage()}
              >
                {t("translate.imageRunBtn")}
              </ExtButton>
            ) : null}
            {crop ? (
              <ExtButton size="sm" variant="ghost" onClick={() => setCrop(null)}>
                {t("translate.imageResetCrop")}
              </ExtButton>
            ) : null}
            {imageSrc || pickedPath ? (
              <ExtButton
                size="sm"
                variant="ghost"
                onClick={() => {
                  revokeObjectUrl();
                  setImageSrc("");
                  setImageName("");
                  setPickedPath("");
                  setCrop(null);
                  setSegments([]);
                  setOcrText("");
                }}
              >
                {t("translate.clear")}
              </ExtButton>
            ) : null}
          </ExtToolbar>
          {stageProgress ? (
            <ExtStageProgressBar
              total={Math.max(1, stageProgress.total)}
              done={stageProgress.loaded}
              label={t("translate.imageStaging")}
            />
          ) : null}
        </div>

        <TranslateImageStage
          t={t}
          imageSrc={imageSrc}
          imageName={imageName}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          overlayCount={overlays.length}
          showTranslatedCanvas={showTranslatedCanvas}
          ocrMs={ocrMs}
          exporting={exporting}
          onExportPng={() => void handleExportPng()}
          stageRef={stageRef}
          imgRef={imgRef}
          overlayCanvasRef={overlayCanvasRef}
          crop={crop}
          normCrop={normCrop}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          ocrText={ocrText}
          onOcrTextChange={setOcrText}
          translatedText={translatedText}
          busy={busy}
          onRetranslate={() => void runTranslateImage({ editedOnly: true })}
          onCopyTranslated={() => {
            void copyToClipboard(translatedText).then((ok) => {
              if (ok) onToast?.(t("common.copied"), "ok");
            });
          }}
        />
      </div>
    </div>
  );
}
