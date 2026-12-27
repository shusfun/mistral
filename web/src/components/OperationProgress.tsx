import type { ComponentChildren } from "preact";
import {
  Badge,
  Button,
  IconCheck,
  IconChevronRight,
  IconRefresh,
  IconSquare,
  normalizeUiLang,
  resolveError,
} from "@shared/design-system";
import {
  formatOperationCompletedText,
  formatOperationErrorMessage,
  formatOperationProgress,
  formatOperationState,
  formatOperationStep,
  isGlossaryCurateSkippedStep,
} from "../operation-labels";
import type { OperationItem } from "../types";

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
  const stateLabel = formatOperationState(op.state, uiLang);

  const rootClass = [
    "op-progress",
    compact ? "compact" : "",
  ]
    .filter(Boolean)
    .join(" ");

  if (op.state === "running") {
    const barWidth =
      info.percent !== null ? Math.max(2, Math.min(100, info.percent)) : 0;
    const summaryText = info.progressText
      ? `${info.stepLabel} · ${info.progressText}`
      : info.stepLabel;

    return (
      <div class={rootClass} data-state="running" role="status" aria-live="polite">
        <div class="op-progress-head">
          <div class="op-progress-main">
            {!hideHeader ? (
              <div class="op-progress-title-row">
                <strong>{kindLabel}</strong>
                <Badge tone="info">{stateLabel}</Badge>
              </div>
            ) : null}
            <div class="op-progress-meta">
              <span>{summaryText}</span>
              {op.detail ? <span class="op-progress-detail">· {op.detail}</span> : null}
            </div>
          </div>
          {onCancel ? (
            <Button
              size="sm"
              variant="ghost"
              icon={<IconSquare size={12} />}
              busy={busyCancel}
              onClick={onCancel}
            >
              {cancelLabel || (en ? "Cancel" : "取消")}
            </Button>
          ) : null}
        </div>
        <div class="mg-progress-track">
          <div
            class={`mg-progress-fill${info.indeterminate ? " indeterminate" : ""}`}
            style={!info.indeterminate ? { width: `${barWidth}%` } : undefined}
          />
        </div>
      </div>
    );
  }

  if (op.state === "pending_restart") {
    return (
      <div
        class={rootClass}
        data-state="pending_restart"
        role="status"
        aria-live="polite"
      >
        <div class="op-progress-head">
          <div class="op-progress-main">
            {!hideHeader ? (
              <div class="op-progress-title-row">
                <strong>{kindLabel}</strong>
                <Badge tone="warning">{stateLabel}</Badge>
              </div>
            ) : null}
            <div class="op-progress-meta">
              <span>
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
              {restartLabel || (en ? "Restart now" : "立即重启")}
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
        <div class={rootClass} data-state="skipped" role="status">
          <div class="op-progress-head">
            <div class="op-progress-skip-line">
              <span class="op-progress-skip-dot" aria-hidden="true" />
              <span>{line}</span>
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
      <div class={rootClass} data-state="success" role="status">
        <div class="op-progress-head">
          <div class="op-progress-success-line">
            <IconCheck size={14} class="op-progress-ok-icon" />
            <span>{line}</span>
          </div>
        </div>
      </div>
    );
  }

  if (op.state === "cancelled") {
    return (
      <div class={rootClass} data-state="cancelled" role="status">
        <div class="op-progress-head">
          <div class="op-progress-main">
            {!hideHeader ? (
              <div class="op-progress-title-row">
                <strong>{kindLabel}</strong>
                <Badge tone="neutral">{stateLabel}</Badge>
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
              icon={<IconRefresh size={13} />}
              busy={busyRetry}
              onClick={onRetry}
            >
              {retryLabel || (en ? "Retry" : "重试")}
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  // failed | interrupted
  const isInterrupted = op.state === "interrupted";
  const resolved = op.error ? resolveError(op.error, uiLang) : null;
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
      data-state={op.state}
      role={isInterrupted ? "status" : "alert"}
    >
      <div class="op-progress-head">
        <div class="op-progress-main">
          {!hideHeader ? (
            <div class="op-progress-title-row">
              <strong>{kindLabel}</strong>
              <Badge tone={isInterrupted ? "warning" : "error"}>
                {stateLabel}
              </Badge>
            </div>
          ) : null}
          <div class="op-progress-error-text">{errorMessage}</div>
        </div>
        {action ? (
          action
        ) : onRetry ? (
          <Button
            size="sm"
            variant={isInterrupted ? "secondary" : "primary"}
            icon={<IconRefresh size={13} />}
            busy={busyRetry}
            onClick={onRetry}
          >
            {retryLabel || (en ? "Retry" : "重试")}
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
