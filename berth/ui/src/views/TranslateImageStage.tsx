import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode, RefObject } from "react";
import { ExtButton, ExtSegmented, ExtTextArea, ExtToolbar, ExtToolbarSpacer } from "@berth/ui-sdk";
import type { TranslateFn } from "../i18n";
import type { CropRect, NormalizedRect } from "../translate/image-helpers";

export interface TranslateImageStageProps {
  readonly t: TranslateFn;
  readonly imageSrc: string;
  readonly imageName: string;
  readonly viewMode: "original" | "translated";
  readonly onViewModeChange: (mode: "original" | "translated") => void;
  readonly overlayCount: number;
  readonly showTranslatedCanvas: boolean;
  readonly ocrMs: number;
  readonly exporting: boolean;
  readonly onExportPng: () => void;
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly imgRef: RefObject<HTMLImageElement | null>;
  readonly overlayCanvasRef: RefObject<HTMLCanvasElement | null>;
  readonly crop: CropRect | null;
  readonly normCrop: NormalizedRect;
  readonly onPointerDown: (ev: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onPointerMove: (ev: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onPointerUp: (ev: ReactPointerEvent<HTMLDivElement>) => void;
  readonly ocrText: string;
  readonly onOcrTextChange: (next: string) => void;
  readonly translatedText: string;
  readonly busy: boolean;
  readonly onRetranslate: () => void;
  readonly onCopyTranslated: () => void;
}

export function TranslateImageStage({
  t,
  imageSrc,
  imageName,
  viewMode,
  onViewModeChange,
  overlayCount,
  showTranslatedCanvas,
  ocrMs,
  exporting,
  onExportPng,
  stageRef,
  imgRef,
  overlayCanvasRef,
  crop,
  normCrop,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  ocrText,
  onOcrTextChange,
  translatedText,
  busy,
  onRetranslate,
  onCopyTranslated,
}: TranslateImageStageProps): ReactNode {
  return (
    <>
      {imageSrc ? (
        <div className="ms-stack-sm">
          <ExtToolbar ariaLabel={t("translate.imageViewLabel")}>
            <ExtSegmented<"original" | "translated">
              ariaLabel={t("translate.imageViewLabel")}
              value={viewMode}
              onChange={onViewModeChange}
              options={[
                { value: "original", label: t("translate.imageViewOriginal") },
                { value: "translated", label: t("translate.imageViewTranslated"), count: overlayCount },
              ]}
            />
            <ExtToolbarSpacer />
            {ocrMs > 0 ? <span className="ms-muted">{t("translate.imageOcrMs", { ms: ocrMs })}</span> : null}
            <ExtButton
              size="sm"
              icon="download"
              variant="secondary"
              busy={exporting}
              disabled={overlayCount === 0}
              onClick={onExportPng}
            >
              {t("translate.imageExportBtn")}
            </ExtButton>
          </ExtToolbar>
          <div
            ref={stageRef}
            className="ms-image-stage"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          >
            <img
              ref={imgRef}
              src={imageSrc}
              alt={imageName || t("translate.imageViewOriginal")}
              className={showTranslatedCanvas ? "ms-image-hidden" : "ms-image-preview"}
              draggable={false}
            />
            <canvas
              ref={overlayCanvasRef}
              className={showTranslatedCanvas ? "ms-image-canvas" : "ms-image-hidden"}
            />
            {crop && viewMode === "original" ? (
              <div
                className="ms-crop-box"
                style={
                  {
                    "--crop-left": `${normCrop.nx0 * 100}%`,
                    "--crop-top": `${normCrop.ny0 * 100}%`,
                    "--crop-width": `${(normCrop.nx1 - normCrop.nx0) * 100}%`,
                    "--crop-height": `${(normCrop.ny1 - normCrop.ny0) * 100}%`,
                  } as CSSProperties
                }
              />
            ) : null}
          </div>
          {viewMode === "translated" && overlayCount > 0 ? (
            <span className="ms-muted">{t("translate.imageAltPeekHint")}</span>
          ) : (
            <span className="ms-muted">{t("translate.imageCropHint")}</span>
          )}
        </div>
      ) : null}

      {ocrText || translatedText ? (
        <div className="ms-card">
          <div className="ms-grid-2">
            <div className="ms-field">
              <span className="ms-field-label">{t("translate.imageOcrText")}</span>
              <ExtTextArea
                rows={5}
                value={ocrText}
                onChange={(e) => onOcrTextChange(e.target.value)}
                aria-label={t("translate.imageOcrText")}
              />
            </div>
            <div className="ms-field">
              <span className="ms-field-label">{t("translate.resultLabel")}</span>
              <ExtTextArea
                rows={5}
                value={translatedText}
                readOnly
                aria-label={t("translate.resultLabel")}
              />
            </div>
          </div>
          <ExtToolbar ariaLabel={t("translate.imageOcrText")}>
            <ExtButton
              size="sm"
              icon="refresh"
              variant="secondary"
              busy={busy}
              disabled={!ocrText.trim()}
              onClick={onRetranslate}
            >
              {t("translate.imageRetranslateBtn")}
            </ExtButton>
            <ExtToolbarSpacer />
            <ExtButton
              size="sm"
              icon="copy"
              variant="secondary"
              disabled={!translatedText}
              onClick={onCopyTranslated}
            >
              {t("translate.copyResult")}
            </ExtButton>
          </ExtToolbar>
        </div>
      ) : null}
    </>
  );
}
