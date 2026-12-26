import "./image-translate.css";
import {
  Button,
  CopyButton,
  IconCamera,
  IconDownload,
  IconImage,
  IconTranslate,
  IconTrash,
  SegmentedControl,
  Textarea,
  formatBytes,
} from "@shared/design-system";
import { isDesktopMode } from "../../api";
import type { ImageOverlay, ImageView } from "../../components/ImageTranslation";
import { OperationProgress } from "../../components/OperationProgress";
import { formatOperationKind } from "../../operation-labels";
import { formatOcrSizeLabel } from "../../translate-input";
import type { StreamSegmentItem } from "../../translate-stream";
import type { OCRStatus, OperationItem, RouteId } from "../../types";
import { resolveOcrEmptyActions } from "../../fault-actions";
import { FaultBanner } from "../../ui/fault-banner";
import { StatusText } from "../../ui/status-text";
import {
  pickTranslatePrimaryAction,
  shouldShowOcrNotice,
  type CropBox,
  type LoadedImage,
} from "./helpers";
import { ImageCropStage } from "./ImageCropStage";
import { ImageOcrEmptyState } from "./ImageOcrEmptyState";
import { SegmentErrorRow } from "./SegmentErrorRow";

export function ImageTranslatePane({
  hidden,
  uiLang,
  en,
  ocr,
  ocrOp,
  ocrInstallError,
  ocrInstallBusy,
  ocrCancelBusy,
  captureBusy,
  image,
  imageView,
  imageTranslations,
  cropBox,
  segments,
  sourceText,
  fullTranslatedText,
  translating,
  isStale,
  exportingImage,
  failedSegmentCount,
  retryingSet,
  retryDeadlines,
  nowMs,
  hasFault,
  onPickImage,
  onCaptureScreen,
  onInstallOcr,
  onCancelOcr,
  onImageViewChange,
  onCropBoxChange,
  onCancelTranslation,
  onTranslateImage,
  onReTranslateEditedText,
  onExportImage,
  onOpenPreview,
  onRemoveImage,
  onSourceTextChange,
  onRetrySegment,
  onOverlayError,
  onNavigate,
}: {
  hidden: boolean;
  uiLang: "zh-CN" | "en";
  en: boolean;
  ocr: OCRStatus;
  ocrOp?: OperationItem;
  ocrInstallError: string | null;
  ocrInstallBusy: boolean;
  ocrCancelBusy: boolean;
  captureBusy: boolean;
  image: LoadedImage | null;
  imageView: ImageView;
  imageTranslations: ImageOverlay[];
  cropBox: CropBox | null;
  segments: StreamSegmentItem[];
  sourceText: string;
  fullTranslatedText: string;
  translating: boolean;
  isStale: boolean;
  exportingImage: boolean;
  failedSegmentCount: number;
  retryingSet: Set<number>;
  retryDeadlines: Record<number, number>;
  nowMs: number;
  hasFault: boolean;
  onPickImage: () => void;
  onCaptureScreen: () => void;
  onInstallOcr: () => void;
  onCancelOcr: () => void;
  onImageViewChange: (view: ImageView) => void;
  onCropBoxChange: (next: CropBox | null | ((prev: CropBox | null) => CropBox | null)) => void;
  onCancelTranslation: () => void;
  onTranslateImage: () => void;
  onReTranslateEditedText: () => void;
  onExportImage: () => void;
  onOpenPreview: () => void;
  onRemoveImage: () => void;
  onSourceTextChange: (value: string) => void;
  onRetrySegment: (seg: StreamSegmentItem) => void;
  onOverlayError: (message: string) => void;
  onNavigate?: (route: RouteId, subPath?: string) => void;
}) {
  const ocrInstalling = ocrOp?.state === "running";
  const showOcrNotice = shouldShowOcrNotice({
    mode: "image",
    ocrInstalled: ocr.installed,
    ocrInstalling,
    ocrError: ocrInstallError,
    opState: ocrOp?.state,
  });
  const ocrUsable = ocr.installed && !ocrInstalling;
  const primaryAction = pickTranslatePrimaryAction({
    mode: "image",
    ocrInstalled: ocr.installed,
  });
  const ocrSizeLabel = formatOcrSizeLabel(ocr.download_bytes, uiLang, formatBytes, {
    estimated: ocr.download_bytes_estimated ?? true,
  });
  const showOpProgress = Boolean(
    ocrOp &&
      (ocrOp.state === "running" ||
        ocrOp.state === "failed" ||
        ocrOp.state === "interrupted" ||
        ocrOp.state === "cancelled"),
  );

  if (!image) {
    return (
      <ImageOcrEmptyState
        hidden={hidden}
        uiLang={uiLang}
        en={en}
        ocr={ocr}
        ocrOp={ocrOp}
        ocrSizeLabel={ocrSizeLabel}
        ocrInstallError={ocrInstallError}
        ocrInstallBusy={ocrInstallBusy}
        ocrCancelBusy={ocrCancelBusy}
        captureBusy={captureBusy}
        showOcrNotice={showOcrNotice}
        showOpProgress={showOpProgress}
        onPickImage={onPickImage}
        onCaptureScreen={onCaptureScreen}
        onInstallOcr={onInstallOcr}
        onCancelOcr={onCancelOcr}
        onNavigate={onNavigate}
      />
    );
  }

  return (
    <div class="mg-mode-pane" hidden={hidden}>
      {showOcrNotice ? (
        <div class="mg-translate-banner-slot">
          {showOpProgress && ocrOp ? (
            <OperationProgress
              op={ocrOp}
              kindLabel={formatOperationKind("ocr_install", uiLang)}
              compact
              lang={uiLang}
              busyCancel={ocrCancelBusy}
              busyRetry={ocrInstallBusy}
              onCancel={ocrOp.state === "running" ? onCancelOcr : undefined}
              onRetry={ocrOp.state !== "running" ? onInstallOcr : undefined}
            />
          ) : (
            <FaultBanner
              tone={ocrInstallError ? "fault" : "attention"}
              reason={
                ocrInstallError
                  ? ocrInstallError
                  : en
                    ? `Local OCR engine required (${ocrSizeLabel}).`
                    : `识别图片中的文字需要本地 OCR 引擎（${ocrSizeLabel}）。`
              }
              actions={
                ocrInstallError
                  ? resolveOcrEmptyActions(ocrInstallError, en).map((a) => ({
                      label: a.label,
                      busy: a.kind === "retry" ? ocrInstallBusy : undefined,
                      onClick: () =>
                        a.kind === "retry" ? onInstallOcr() : a.route && onNavigate?.(a.route, a.subPath),
                    }))
                  : [{ label: en ? "Install OCR" : "安装 OCR", busy: ocrInstallBusy, onClick: onInstallOcr }]
              }
            />
          )}
        </div>
      ) : null}

      <div class="mg-image-workbench">
        <div class="mg-image-preview">
          <div class="mg-studio-head">
            <div class="mg-image-head-left">
              <SegmentedControl
                value={imageTranslations.length ? imageView : "original"}
                onChange={onImageViewChange}
                options={[
                  { value: "original", label: en ? "Original" : "原图" },
                  {
                    value: "translated",
                    label: en ? "Translated" : "译图",
                    disabled: !imageTranslations.length,
                  },
                ]}
                ariaLabel={en ? "Image view" : "图片预览模式"}
              />
              {failedSegmentCount > 0 ? (
                <StatusText
                  state="attention"
                  label={
                    en
                      ? `${failedSegmentCount} untranslated`
                      : `还有 ${failedSegmentCount} 段未译出`
                  }
                />
              ) : null}
            </div>
            <div class="actions mg-image-actions">
              <Button size="sm" variant="secondary" icon={<IconImage size={14} />} onClick={onPickImage}>
                {en ? "Replace" : "换一张"}
              </Button>
              {isDesktopMode && ocr.platform_capture ? (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<IconCamera size={14} />}
                  busy={captureBusy}
                  onClick={onCaptureScreen}
                >
                  {en ? "Screenshot" : "截图"}
                </Button>
              ) : null}
              <Button
                size="sm"
                icon={<IconDownload size={14} />}
                disabled={!imageTranslations.length}
                busy={exportingImage}
                onClick={onExportImage}
              >
                {en ? "Save PNG" : "保存译图"}
              </Button>
              {isDesktopMode ? (
                <Button size="sm" onClick={onOpenPreview}>
                  {en ? "Open in new window" : "独立预览"}
                </Button>
              ) : null}
              {cropBox ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    onCancelTranslation();
                    onCropBoxChange(null);
                  }}
                >
                  {en ? "Clear crop" : "取消框选"}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant={primaryAction === "translate" && !hasFault ? "primary" : "secondary"}
                disabled={!ocrUsable}
                title={
                  ocrUsable
                    ? undefined
                    : en
                      ? "Install the local OCR engine first"
                      : "先安装本地 OCR 引擎"
                }
                icon={<IconTranslate size={14} />}
                busy={translating}
                onClick={onTranslateImage}
              >
                {en ? "Translate" : "翻译"}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon={<IconTrash size={14} />}
                aria-label={en ? "Delete image" : "删除图片"}
                title={en ? "Delete image" : "删除图片"}
                onClick={onRemoveImage}
              />
            </div>
          </div>

          <ImageCropStage
            uiLang={uiLang}
            en={en}
            image={image}
            imageView={imageView}
            imageTranslations={imageTranslations}
            cropBox={cropBox}
            onCropBoxChange={onCropBoxChange}
            onCancelTranslation={onCancelTranslation}
            onOverlayError={onOverlayError}
          />
        </div>

        <section class="mg-image-text-panel" aria-labelledby="mg-image-translation-title">
          <div class="mg-studio-head">
            <h2 id="mg-image-translation-title">{en ? "Translation" : "译文"}</h2>
            <CopyButton
              text={fullTranslatedText}
              label={en ? "Copy all" : "复制全部译文"}
              size="sm"
              lang={uiLang}
            />
          </div>
          <div
            class="mg-image-translation-text"
            tabIndex={0}
            aria-labelledby="mg-image-translation-title"
            aria-busy={translating}
          >
            {segments.length > 0 ? (
              <div class="mg-image-para-list">
                {segments.map((seg) => {
                  const isRetrying = retryingSet.has(seg.index);
                  const isBusy = seg.status === "loading" || isRetrying;
                  if (seg.translation) {
                    return (
                      <div key={seg.index} class="mg-image-para-item">
                        <p class="mg-image-para-trans">{seg.translation}</p>
                      </div>
                    );
                  }
                  if (isBusy) {
                    return (
                      <div key={seg.index} class="mg-image-para-item">
                        <span class="hint">{en ? "Translating…" : "翻译中…"}</span>
                      </div>
                    );
                  }
                  if (seg.error) {
                    return (
                      <div key={seg.index} class="mg-image-para-item">
                        <SegmentErrorRow
                          seg={seg}
                          uiLang={uiLang}
                          en={en}
                          isRetrying={isRetrying}
                          isStale={isStale}
                          retryDeadline={retryDeadlines[seg.index]}
                          nowMs={nowMs}
                          onRetry={onRetrySegment}
                        />
                      </div>
                    );
                  }
                  return null;
                })}
              </div>
            ) : (
              <span class="hint">
                {translating
                  ? en
                    ? "Translating…"
                    : "正在翻译…"
                  : en
                    ? "Translation appears here."
                    : "识别并翻译后，译文显示在这里。"}
              </span>
            )}
          </div>
        </section>

        <section class="mg-image-text-panel" aria-labelledby="mg-image-source-title">
          <div class="mg-studio-head">
            <h2 id="mg-image-source-title">{en ? "Recognized text" : "识别原文"}</h2>
            <div class="mg-studio-head-right">
              <CopyButton
                text={sourceText}
                label={en ? "Copy" : "复制原文"}
                size="sm"
                lang={uiLang}
              />
              <Button
                size="sm"
                disabled={!sourceText.trim()}
                busy={translating}
                onClick={onReTranslateEditedText}
              >
                {en ? "Re-translate" : "重译"}
              </Button>
            </div>
          </div>
          <Textarea
            class="mg-image-source-text"
            aria-labelledby="mg-image-source-title"
            placeholder={
              en
                ? "Recognized text appears here and can be edited."
                : "识别原文显示在这里，可直接修改。"
            }
            value={sourceText}
            onValueInput={onSourceTextChange}
          />
        </section>
      </div>
    </div>
  );
}
