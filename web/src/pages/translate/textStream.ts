import { ApiError, newTrace } from "../../api";
import {
  normalizeDetectedSourceLang,
  resolveDetectedSourceLang,
} from "../../translate-input";
import {
  applyStreamEvent,
  createStreamId,
  type StreamSegmentItem,
} from "../../translate-stream";
import type { TranslateRouting } from "./helpers";
import { readTranslateStream } from "./streamTransport";

export interface RetryDeadlineEvent {
  index: number;
  error?: string;
  retry_after_seconds?: number;
}

export async function runRetrySegmentRequest({
  seg,
  sourceLang,
  targetLang,
  routing,
  selectedDeployment,
  signal,
  onSegmentEvent,
  onRetryDeadline,
  onDetectedSourceLang,
  onRefresh,
}: {
  seg: StreamSegmentItem;
  sourceLang: string;
  targetLang: string;
  routing: TranslateRouting;
  selectedDeployment: string;
  signal: AbortSignal;
  onSegmentEvent: (updater: (prev: StreamSegmentItem[]) => StreamSegmentItem[]) => void;
  onRetryDeadline: (ev: RetryDeadlineEvent) => void;
  onDetectedSourceLang: (updater: (cur: string | undefined) => string | undefined) => void;
  onRefresh: () => Promise<void>;
}): Promise<void> {
  let backendDetected: string | undefined;
  try {
    await readTranslateStream(
      {
        segments: [{ index: seg.index, source: seg.source, priority: 0 }],
        source_lang: sourceLang || "auto",
        target_lang: targetLang,
        domain: "*",
        routing,
        model: selectedDeployment,
        stream_id: createStreamId(),
      },
      newTrace(),
      signal,
      (ev) => {
        if (ev.type === "segment") {
          onSegmentEvent((prev) => applyStreamEvent(prev, ev));
          onRetryDeadline(ev);
          const segDetected = normalizeDetectedSourceLang(ev.detected_source_lang);
          if (segDetected) {
            backendDetected = segDetected;
            onDetectedSourceLang((cur) => resolveDetectedSourceLang(sourceLang, segDetected, cur));
          }
        } else if (ev.type === "done") {
          const resolved = resolveDetectedSourceLang(
            sourceLang,
            backendDetected,
            ev.detected_source_lang,
          );
          if (resolved) {
            onDetectedSourceLang((cur) =>
              resolveDetectedSourceLang(sourceLang, backendDetected, cur || resolved),
            );
          }
        }
      },
      () => void onRefresh().catch(() => {}),
    );
  } catch (error) {
    if (!(error instanceof ApiError && error.message === "cancelled")) {
      onSegmentEvent((prev) =>
        prev.map((item) =>
          item.index === seg.index
            ? {
                ...item,
                status: "error",
                error: error instanceof ApiError ? error.message : "translation_failed",
              }
            : item,
        ),
      );
    }
  }
}
