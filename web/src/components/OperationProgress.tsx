import type { ComponentChildren } from "preact";
import {
  Button,
  IconChevronRight,
  IconClose,
  IconRefresh,
  normalizeUiLang,
  resolveError,
} from "@shared/design-system";
import {
  formatOcrFailureMessage,
  formatOperationCompletedText,
  formatOperationErrorMessage,
  formatOperationProgress,
  formatOperationStatusLabel,
  formatOperationStep,
  getOperationActionLabels,
  isGlossaryCurateSkippedStep,
  isQueuedOperation,
  operationStatusState,
} from "../operation-labels";
import { StatusText } from "../ui/status-text";
import type { OperationItem } from "../types";
import "./operation-progress/operation-progress.css";

export interface OperationProgressProps {
  op?: OperationItem;
  kindLabel: string;
  onCancel?: () => void;
  onRetry?: () => void;
  onRestart?: () => void;
  action?: ComponentChildren;
  compact?: boolean;
  hideHeader?: boolean;
  lang?: string | null;
  busyCancel?: boolean;
  busyRetry?: boolean;
  cancelLabel?: string;
  retryLabel?: string;
  restartLabel?: string;
  successDetail?: string;
}

export function OperationProgress({
  op,
  kindLabel,
  onCancel,
  onRetry,
  onRestart,
  action,
  compact = false,
  hideHeader = false,
  lang,
  busyCancel = false,
  busyRetry = false,
  cancelLabel,
  retryLabel,
  restartLabel,
  successDetail,
}: OperationProgressProps) {
  if (!op) return null;

  const uiLang = normalizeUiLang(
    lang ?? (typeof document !== "undefined" ? document.documentElement.lang : "zh-CN"),
  );
  const en = uiLang === "en";
  const info = formatOperationProgress(op, uiLang);
  const statusState = operationStatusState(op);
  const stateLabel = formatOperationStatusLabel(op, uiLang);
  const actions = getOperationActionLabels(uiLang);
  const queued = isQueuedOperation(op);

  const rootClass = [
    "op-progress",
    compact ? "compact" : "ui-status-accent",
  ]
    .filter(Boolean)
    .join(" ");

  if (op.state === "running") {
    const barWidth =
      info.percent !== null ? Math.max(2, Math.min(100, info.percent)) : 0;
    const summaryText = queued
      ? info.stepLabel
      : info.progressText
        ? `${info.stepLabel} · ${info.progressText}`
        : info.stepLabel;
    const barClass = [
      "mg-progress-fill",
      queued ? "queued" : info.indeterminate ? "indeterminate" : "",
    ]
      .filter(Boolean)
      .join(" ");
    const valueText = queued
      ? en
        ? "Queued"
        : "排队中"
      : info.indeterminate
        ? info.unknownHint || (en ? "Progress unknown" : "进度未知")
        : info.progressText
          ? `${info.progressText} (${info.percentLabel})`
          : info.percentLabel || `${barWidth}%`;

    return (
      <div
        class={rootClass}
        data-state={queued ? "queued" : "active"}
        role="status"
        aria-live="polite"
      >
        <div class="op-progress-head">
          <div class="op-progress-main">
            {!hideHeader ? (
              <div class="op-progress-title-row">
                <strong>{kindLabel}</strong>
                <StatusText state={statusState} label={stateLabel} lang={uiLang} />
              </div>
            ) : null}
            {summaryText || op.detail || info.unknownHint ? (
              <div class="op-progress-meta">
                {summaryText ? <span>{summaryText}</span> : null}
                {op.detail ? (
                  <span class="op-progress-detail">
                    {summaryText ? "· " : ""}
                    {op.detail}
                  </span>
                ) : null}
                {info.unknownHint ? (
                  <span class="op-progress-unknown-hint">
                    {summaryText || op.detail ? "· " : ""}
                    {info.unknownHint}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
          {onCancel ? (
            <Button
              size="sm"
              variant="ghost"
              icon={<IconClose size={13} />}
              busy={busyCancel}
              onClick={onCancel}
            >
              {cancelLabel || actions.cancel}
            </Button>
          ) : null}
        </div>
        <div class="op-progress-bar-row">
          <div
            class="mg-progress-track"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={info.indeterminate ? undefined : barWidth}
            aria-valuetext={valueText}
          >
            <div
              class={barClass}
              style={!info.indeterminate ? { width: `${barWidth}%` } : undefined}
            />
          </div>
          {info.percentLabel ? (
            <span class="op-progress-percent">{info.percentLabel}</span>
          ) : null}
        </div>
      </div>
    );
  }

  if (op.state === "pending_restart") {
    return (
      <div
        class={rootClass}
        data-state="active"
        role="status"
        aria-live="polite"
      >
        <div class="op-progress-head">
          <div class="op-progress-main">
            {!hideHeader ? (
              <div class="op-progress-title-row">
                <strong>{kindLabel}</strong>
                <StatusText state={statusState} label={stateLabel} lang={uiLang} />
              </div>
            ) : null}
            <div class="op-progress-meta">
              <span class="op-progress-info-note">
                {info.stepLabel ||
                  (en
                    ? "Ready to restart to finish applying."
                    : "已下载并校验完毕，重启后生效。")}
              </span>
              {op.detail ? <span class="op-progress-detail">· {op.detail}</span> : null}
            </div>
          </div>
          {onRestart ? (
            <Button size="sm" variant="primary" onClick={onRestart}>
              {restartLabel || actions.restart}
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  if (op.state === "success") {
    const isSkipped =
      op.kind === "glossary_curate" && isGlossaryCurateSkippedStep(op.step);
    if (isSkipped) {
      const line =
        successDetail || op.detail || formatOperationStep(op.step, uiLang);
      return (
        <div class={rootClass} data-state="off" role="status">
          <div class="op-progress-head">
            <div class="op-progress-skip-line">
              <StatusText state="off" label={line} lang={uiLang} />
            </div>
          </div>
        </div>
      );
    }
    const line =
      successDetail ||
      op.detail ||
      formatOperationCompletedText(kindLabel, uiLang);
    return (
      <div class={rootClass} data-state="ok" role="status">
        <div class="op-progress-head">
          <div class="op-progress-success-line">
            <StatusText state={statusState} label={line} lang={uiLang} />
          </div>
        </div>
      </div>
    );
  }

  if (op.state === "cancelled") {
    return (
      <div class={rootClass} data-state="off" role="status">
        <div class="op-progress-head">
          <div class="op-progress-main">
            {!hideHeader ? (
              <div class="op-progress-title-row">
                <strong>{kindLabel}</strong>
                <StatusText state={statusState} label={stateLabel} lang={uiLang} />
              </div>
            ) : null}
            <div class="op-progress-meta">
              <span>
                {en
                  ? "Cancelled. Previously installed assets remain intact."
                  : "已取消，先前安装的模型与运行时保持完整。"}
              </span>
            </div>
          </div>
          {onRetry ? (
            <Button
              size="sm"
              variant="secondary"
              icon={<IconRefresh size={13} />}
              busy={busyRetry}
              onClick={onRetry}
            >
              {retryLabel || actions.retry}
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  // failed | interrupted
  const isInterrupted = op.state === "interrupted";
  // OCR 失败不能套用运行时的「改用 CPU」建议，走 OCR 专用文案。
  const resolved = op.error
    ? op.kind === "ocr_install"
      ? { ...resolveError(op.error, uiLang), message: formatOcrFailureMessage(op.error, uiLang) }
      : resolveError(op.error, uiLang)
    : null;
  const errorMessage = resolved
    ? formatOperationErrorMessage(op, uiLang)
    : isInterrupted
      ? en
        ? `${kindLabel} was interrupted. Retry to resume.`
        : `${kindLabel}已中断，点击重试可继续。`
      : en
        ? `${kindLabel} failed. Please retry.`
        : `${kindLabel}未成功，请重试。`;
  // 后端把错误码放 op.error、脱敏后的原文放 op.detail；两者都可能单独出现。
  const rawDetail =
    op.detail?.trim() ||
    (op.error && resolved && resolved.raw && resolved.raw !== resolved.message
      ? resolved.raw
      : op.error && op.error.includes(":")
        ? op.error
        : undefined);

  return (
    <div
      class={rootClass}
      data-state={statusState}
      role={isInterrupted ? "status" : "alert"}
    >
      <div class="op-progress-head">
        <div class="op-progress-main">
          {!hideHeader ? (
            <div class="op-progress-title-row">
              <strong>{kindLabel}</strong>
              <StatusText state={statusState} label={stateLabel} lang={uiLang} />
            </div>
          ) : null}
          <div class="op-progress-error-text">{errorMessage}</div>
        </div>
        {action ? (
          action
        ) : onRetry ? (
          <Button
            size="sm"
            variant="secondary"
            icon={<IconRefresh size={13} />}
            busy={busyRetry}
            onClick={onRetry}
          >
            {retryLabel || actions.retry}
          </Button>
        ) : null}
      </div>
      {rawDetail ? (
        <details class="feedback-details">
          <summary>
            <span>{en ? "Technical details" : "展开原始原因"}</span>
            <IconChevronRight size={14} class="ds-chevron" />
          </summary>
          <div class="ds-disclosure-body">
            <pre>{rawDetail}</pre>
          </div>
        </details>
      ) : null}
    </div>
  );
}
