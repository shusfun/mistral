import { Button, IconRefresh, resolveError } from "@shared/design-system";
import {
  formatRemainingSeconds,
  isRateLimitError,
  isRetryableWarningError,
} from "../../translate-input";
import type { StreamSegmentItem } from "../../translate-stream";
import { StatusText } from "../../ui/status-text";

export function SegmentErrorRow({
  seg,
  uiLang,
  en,
  isRetrying,
  isStale,
  retryDeadline,
  nowMs,
  onRetry,
}: {
  seg: StreamSegmentItem;
  uiLang: "zh-CN" | "en";
  en: boolean;
  isRetrying: boolean;
  isStale: boolean;
  retryDeadline?: number;
  nowMs: number;
  onRetry: (seg: StreamSegmentItem) => void;
}) {
  if (seg.error === "cloud_image_confirmation_required") {
    return (
      <div class="mg-para-error-row">
        <StatusText
          state="attention"
          dot={false}
          label={
            en
              ? "Waiting for confirmation to send recognized text to cloud."
              : "等待确认允许将识别文字发送至云端。"
          }
        />
      </div>
    );
  }
  const remainingSec = formatRemainingSeconds(retryDeadline, nowMs);
  const retryable = isRetryableWarningError(seg.error);
  const rateLimited = isRateLimitError(seg.error);
  const errorText = rateLimited
    ? remainingSec > 0
      ? en
        ? `Rate limited. Retry in ${remainingSec}s.`
        : `服务限流，${remainingSec} 秒后可重试`
      : en
        ? "Rate limited. Please retry."
        : "服务限流，请重试"
    : resolveError(seg.error || "translation_failed", uiLang).message;
  const retryDisabled = isStale || remainingSec > 0;
  const retryTitle = isStale
    ? en
      ? "Source changed — click Translate to update"
      : "原文已改，请点翻译更新"
    : remainingSec > 0
      ? en
        ? `Available in ${remainingSec}s`
        : `${remainingSec} 秒后可重试`
      : undefined;
  const retryText =
    remainingSec > 0
      ? en
        ? `Retry (${remainingSec}s)`
        : `重试（${remainingSec} 秒）`
      : en
        ? "Retry"
        : "重试";
  return (
    <div class="mg-para-error-row">
      <StatusText
        state={retryable ? "attention" : "fault"}
        dot={false}
        label={errorText}
      />
      <Button
        size="sm"
        variant="ghost"
        icon={<IconRefresh size={13} />}
        busy={isRetrying}
        disabled={retryDisabled}
        title={retryTitle}
        onClick={() => onRetry(seg)}
      >
        {retryText}
      </Button>
    </div>
  );
}
