import type { ReactNode } from "react";
import { ExtButton, ExtStageProgressBar, ExtStatusBadge } from "@berth/ui-sdk";
import { formatBytes } from "../helpers";
import type { TranslateFn } from "../i18n";
import type { OCRStatus, OperationItem } from "../types";

export interface TranslateOcrCardProps {
  readonly t: TranslateFn;
  readonly ocr?: OCRStatus;
  readonly ocrOp?: OperationItem;
  readonly ocrBusy: boolean;
  readonly onInstall: () => void;
  readonly onDelete: () => void;
}

export function TranslateOcrCard({
  t,
  ocr,
  ocrOp,
  ocrBusy,
  onInstall,
  onDelete,
}: TranslateOcrCardProps): ReactNode {
  return (
    <div className="ms-card">
      <div className="ms-row-between">
        <div className="ms-row">
          <h3 className="ms-section-title">{t("translate.ocrSection")}</h3>
          <ExtStatusBadge
            tone={ocr?.installed ? "ok" : "neutral"}
            label={
              ocr?.installed
                ? t("translate.ocrInstalled", {
                    engine: ocr.engine || "OCR",
                    size: formatBytes(ocr.disk_bytes),
                  })
                : t("translate.ocrMissing", { size: formatBytes(ocr?.download_bytes) })
            }
          />
        </div>
        <div className="ms-row">
          {ocr?.installed ? (
            <ExtButton size="sm" icon="trash" variant="danger" busy={ocrBusy} onClick={onDelete}>
              {t("translate.ocrDelete")}
            </ExtButton>
          ) : (
            <ExtButton
              size="sm"
              icon="download"
              variant="secondary"
              busy={ocrBusy}
              disabled={Boolean(ocrOp)}
              disabledReason={ocrOp ? ocrOp.step || t("common.loading") : undefined}
              onClick={onInstall}
            >
              {t("translate.ocrInstall")}
            </ExtButton>
          )}
        </div>
      </div>
      {ocrOp ? (
        <ExtStageProgressBar
          total={Math.max(1, ocrOp.total || 100)}
          done={Math.max(0, ocrOp.progress || 0)}
          indeterminate={!ocrOp.total}
          label={ocrOp.step || t("translate.ocrSection")}
        />
      ) : null}
    </div>
  );
}
