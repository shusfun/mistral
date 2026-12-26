import { Button, IconCamera, IconDownload, IconImage } from "@shared/design-system";
import { isDesktopMode } from "../../api";
import { OperationProgress } from "../../components/OperationProgress";
import { resolveOcrEmptyActions } from "../../fault-actions";
import { formatOcrFailureMessage, formatOperationKind } from "../../operation-labels";
import type { OCRStatus, OperationItem, RouteId } from "../../types";
import { EmptyState } from "../../ui/primitives";

export function ImageOcrEmptyState({
  hidden,
  uiLang,
  en,
  ocr,
  ocrOp,
  ocrSizeLabel,
  ocrInstallError,
  ocrInstallBusy,
  ocrCancelBusy,
  captureBusy,
  showOcrNotice,
  showOpProgress,
  onPickImage,
  onCaptureScreen,
  onInstallOcr,
  onCancelOcr,
  onNavigate,
}: {
  hidden: boolean;
  uiLang: "zh-CN" | "en";
  en: boolean;
  ocr: OCRStatus;
  ocrOp?: OperationItem;
  ocrSizeLabel: string;
  ocrInstallError: string | null;
  ocrInstallBusy: boolean;
  ocrCancelBusy: boolean;
  captureBusy: boolean;
  showOcrNotice: boolean;
  showOpProgress: boolean;
  onPickImage: () => void;
  onCaptureScreen: () => void;
  onInstallOcr: () => void;
  onCancelOcr: () => void;
  onNavigate?: (route: RouteId, subPath?: string) => void;
}) {
  const ocrInstalling = ocrOp?.state === "running";

  const renderOcrFaultActions = (message: string, compact = false) => {
    const actions = resolveOcrEmptyActions(message, en).filter(
      (a) => a.kind === "retry" || Boolean(onNavigate && a.route),
    );
    if (actions.length === 0) return null;
    return (
      <div class="mg-image-empty-actions">
        {actions.map((act, index) =>
          act.kind === "retry" ? (
            <Button
              key={act.kind}
              size={compact ? "sm" : undefined}
              variant={index === 0 ? "primary" : "secondary"}
              busy={ocrInstallBusy}
              disabled={ocrInstalling}
              onClick={onInstallOcr}
            >
              {act.label}
            </Button>
          ) : (
            <Button
              key={act.kind}
              size={compact ? "sm" : undefined}
              variant={index === 0 ? "primary" : "secondary"}
              onClick={() => act.route && onNavigate?.(act.route, act.subPath)}
            >
              {act.label}
            </Button>
          ),
        )}
      </div>
    );
  };

  const renderOcrControlBlock = () => {
    if (showOpProgress && ocrOp) {
      const isFailure = ocrOp.state === "failed" || ocrOp.state === "interrupted";
      const opMessage = isFailure && ocrOp.error ? formatOcrFailureMessage(ocrOp.error, uiLang) : "";
      const opAction = opMessage ? renderOcrFaultActions(opMessage, true) : undefined;
      return (
        <div class="mg-image-empty-progress">
          <OperationProgress
            op={ocrOp}
            kindLabel={formatOperationKind("ocr_install", uiLang)}
            compact
            lang={uiLang}
            busyCancel={ocrCancelBusy}
            busyRetry={ocrInstallBusy}
            action={opAction}
            onCancel={ocrOp.state === "running" ? onCancelOcr : undefined}
            onRetry={!opAction && ocrOp.state !== "running" ? onInstallOcr : undefined}
          />
        </div>
      );
    }
    if (ocrInstallError) {
      return (
        <EmptyState
          icon={<IconDownload size={24} />}
          title={en ? "OCR installation failed" : "本地 OCR 引擎安装失败"}
          action={renderOcrFaultActions(ocrInstallError)}
        >
          {ocrInstallError}
        </EmptyState>
      );
    }
    return (
      <EmptyState
        icon={<IconImage size={24} />}
        title={
          en
            ? `Local OCR engine required (${ocrSizeLabel})`
            : `识别图片中的文字需要本地 OCR 引擎（${ocrSizeLabel}）`
        }
        action={
          <Button
            variant="primary"
            icon={<IconDownload size={14} />}
            busy={ocrInstallBusy}
            disabled={ocrInstalling}
            onClick={onInstallOcr}
          >
            {en ? "Install OCR" : "安装 OCR"}
          </Button>
        }
      >
        {en
          ? "Images are recognized offline on this device before translation."
          : "图片先在本机离线识别文字，再按你的渠道顺序翻译。"}
      </EmptyState>
    );
  };

  return (
    <div class="mg-mode-pane" hidden={hidden}>
      <div class="mg-image-empty-shell">
        {showOcrNotice ? (
          renderOcrControlBlock()
        ) : (
          <EmptyState
            icon={<IconImage size={24} />}
            title={
              en
                ? "Drop, paste, or choose an image to translate"
                : "拖入、粘贴或选择图片开始翻译"
            }
            action={
              <div class="mg-image-empty-actions">
                <Button
                  variant="primary"
                  icon={<IconImage size={14} />}
                  onClick={onPickImage}
                >
                  {en ? "Choose image" : "选择图片"}
                </Button>
                {isDesktopMode && ocr.platform_capture ? (
                  <Button
                    variant="secondary"
                    icon={<IconCamera size={14} />}
                    busy={captureBusy}
                    onClick={onCaptureScreen}
                  >
                    {en ? "Screenshot" : "截图翻译"}
                  </Button>
                ) : null}
              </div>
            }
          />
        )}
      </div>
    </div>
  );
}
