import { childTrace } from "../trace";
import type { Trace } from "../types";
import type { StreamEvent } from "../manager-client";
import { originFromSegment, type TranslationOrigin } from "./origin";
import {
  disconnectBackoffMs,
  isFatalPageError,
  isWakingStage,
  MODEL_REFILL,
  remainingRetryDelayMs,
  shouldRetryDisconnect,
} from "./stream-policy";
import {
  stageProgressCopy,
  wakingNoticeCopy,
  type SendFn,
  type Unit,
  type UpdateProgressFn,
} from "./content-helpers";

export interface StreamUnitsContext {
  isTopFrame: boolean;
  getGeneration: () => number;
  getTrace: () => Trace | undefined;
  isActive: () => boolean;
  getRuntimeLoading: () => boolean;
  setRuntimeLoading: (v: boolean) => void;
  getRetryNotBefore: () => number;
  incRunning: () => void;
  decRunning: () => void;
  getLang: () => string;
  modelQueue: Map<Unit, number>;
  queuedUnits: Set<Unit>;
  pendingUnits: Set<Unit>;
  streamHandlers: Map<string, (ev: StreamEvent) => void>;
  isExpectedReload: () => boolean;
  memKeyFor: (source: string) => string;
  leaveManagerQueue: (unit: Unit) => void;
  clearMark: (unit: Unit) => void;
  markUnitFailed: (unit: Unit, code?: string) => void;
  renderUnit: (
    unit: Unit,
    value: string | null | undefined,
    version: number,
    t: Trace,
    origin?: TranslationOrigin,
  ) => boolean;
  releaseInFlight: (memKey: string) => void;
  fanoutInFlightSuccess: (
    memKey: string,
    value: string,
    origin?: TranslationOrigin,
  ) => void;
  fanoutInFlightFailure: (memKey: string, code: string) => void;
  updateProgress: UpdateProgressFn;
  pause: (
    kind:
      | "user"
      | "restart"
      | "navigation"
      | "config-updated"
      | "original"
      | "error",
    errorCode?: string,
  ) => void;
  scheduleRetryAfter: (delayMs: number, token: number) => void;
  scheduleDispatch: (delayMs: number) => void;
  pumpModelQueue: () => void;
  complete: () => void;
  send: SendFn;
}

export function dispatchStreamUnits(
  ctx: StreamUnitsContext,
  picked: { u: Unit; p: number }[],
) {
  const token = ctx.getGeneration();
  const streamId = crypto.randomUUID();
  const streamTrace = childTrace(ctx.getTrace()!, { batchId: streamId });
  const versions = picked.map(({ u }) => ctx.modelQueue.get(u) ?? u.version);
  picked.forEach(({ u, p }, index) => {
    ctx.modelQueue.delete(u);
    u.queued = { streamId, index, priority: p };
    ctx.queuedUnits.add(u);
  });

  const isEn = ctx.getLang() === "en";
  if (ctx.getRuntimeLoading()) {
    ctx.updateProgress(
      isEn ? "Waking local model…" : "正在唤醒本地模型…",
      isEn
        ? "Viewport segments use cloud fallback if configured"
        : "视口内段落优先返回，其余段落就绪后逐段回填",
      "neutral",
    );
  } else {
    ctx.updateProgress(isEn ? "Streaming translations…" : "正在流式回填译文…");
  }

  let fatalError: string | undefined;
  ctx.streamHandlers.set(streamId, (ev: StreamEvent) => {
    if (token !== ctx.getGeneration()) return;
    if (ev.type === "stage") {
      if (isWakingStage(ev)) {
        if (ctx.isTopFrame) {
          const copy = wakingNoticeCopy(isEn);
          ctx.updateProgress(copy.statusText, copy.hintText, "neutral");
        }
        return;
      }
      const copy = stageProgressCopy(ev, isEn);
      ctx.updateProgress(copy.statusText, copy.hintText, "neutral");
      return;
    }
    if (ev.type === "cancelled" || ev.type === "failed") {
      const code =
        ev.type === "failed" ? ev.error || "translation_failed" : "CANCELLED";
      for (const { u } of picked) {
        if (u.translation === undefined && !u.failed && u.isConnected()) {
          ctx.leaveManagerQueue(u);
          const mk = ctx.memKeyFor(u.source);
          if (ev.type === "failed") {
            ctx.markUnitFailed(u, code);
            ctx.fanoutInFlightFailure(mk, code);
          } else {
            ctx.releaseInFlight(mk);
            u.dispatched = false;
            ctx.clearMark(u);
          }
        }
      }
      ctx.updateProgress();
      return;
    }
    if (ev.type === "segment") {
      const u = picked[ev.index]?.u;
      if (!u) return;
      ctx.setRuntimeLoading(false);
      ctx.leaveManagerQueue(u);
      const mk = ctx.memKeyFor(u.source);
      if (ev.translation) {
        const origin = originFromSegment(ev);
        ctx.renderUnit(
          u,
          ev.translation,
          versions[ev.index],
          streamTrace,
          origin,
        );
        ctx.fanoutInFlightSuccess(mk, ev.translation, origin);
        ctx.updateProgress(
          isEn ? "Translating…" : "正在逐段回填…",
          "",
          "neutral",
        );
      } else {
        const code = ev.error || "translation_failed";
        if (isFatalPageError(code)) {
          // Cancel stream immediately on fatal errors instead of waiting for the batch to finish (E-12).
          fatalError = code;
          for (const { u: item } of picked) {
            ctx.releaseInFlight(ctx.memKeyFor(item.source));
            if (item.translation === undefined) {
              item.dispatched = false;
              ctx.clearMark(item);
            }
          }
          ctx.pause("error", code);
          return;
        }
        ctx.markUnitFailed(u, code);
        ctx.fanoutInFlightFailure(mk, code);
        ctx.updateProgress();
      }
      if (ctx.queuedUnits.size <= MODEL_REFILL) ctx.pumpModelQueue();
    }
  });

  ctx.incRunning();
  void ctx
    .send("TRANSLATE_STREAM", {
      streamId,
      segments: picked.map(({ u, p }, index) => ({
        index,
        source: u.source,
        priority: p,
      })),
      sourceLang: document.documentElement.lang || "auto",
      trace: streamTrace,
    })
    .then(() => {
      if (token !== ctx.getGeneration() || fatalError) return;
      // Clear pending placeholders and mark any segment that never received a result as failed (E-12).
      for (const { u } of picked) {
        if (u.translation === undefined && !u.failed && u.isConnected()) {
          ctx.leaveManagerQueue(u);
          ctx.markUnitFailed(u, "STREAM_INTERRUPTED");
          ctx.fanoutInFlightFailure(
            ctx.memKeyFor(u.source),
            "STREAM_INTERRUPTED",
          );
        } else {
          ctx.releaseInFlight(ctx.memKeyFor(u.source));
        }
      }
      ctx.updateProgress();
    })
    .catch((err) => {
      if (token !== ctx.getGeneration() || fatalError) return;
      const code = err instanceof Error ? err.message : "translation_failed";
      if (
        code === "EXTENSION_DISCONNECTED" &&
        chrome.runtime?.id &&
        !ctx.isExpectedReload()
      ) {
        const retryable: Unit[] = [];
        let maxAttempt = 0;
        for (const { u } of picked) {
          const mk = ctx.memKeyFor(u.source);
          if (u.translation !== undefined) {
            ctx.releaseInFlight(mk);
            continue;
          }
          const prev = u.disconnectRetries ?? 0;
          if (shouldRetryDisconnect(prev)) {
            u.disconnectRetries = prev + 1;
            maxAttempt = Math.max(maxAttempt, u.disconnectRetries);
            u.dispatched = false;
            ctx.pendingUnits.add(u);
            retryable.push(u);
            ctx.fanoutInFlightFailure(mk, "RETRY_WAIT");
          } else {
            ctx.markUnitFailed(u, "EXTENSION_DISCONNECTED");
            ctx.fanoutInFlightFailure(mk, "EXTENSION_DISCONNECTED");
          }
        }
        if (retryable.length > 0) {
          ctx.scheduleRetryAfter(disconnectBackoffMs(maxAttempt), token);
        } else {
          ctx.updateProgress();
        }
        return;
      }
      for (const { u } of picked) {
        ctx.releaseInFlight(ctx.memKeyFor(u.source));
        if (u.translation === undefined) {
          u.dispatched = false;
          ctx.clearMark(u);
        }
      }
      ctx.pause("error", code);
    })
    .finally(() => {
      ctx.streamHandlers.delete(streamId);
      for (const { u } of picked) {
        if (u.queued?.streamId === streamId) ctx.leaveManagerQueue(u);
      }
      ctx.decRunning();
      if (ctx.isActive() && token === ctx.getGeneration()) {
        if (ctx.pendingUnits.size > 0) {
          const retryWait = remainingRetryDelayMs(
            Date.now(),
            ctx.getRetryNotBefore(),
          );
          if (retryWait > 0) {
            ctx.scheduleRetryAfter(retryWait, token);
          } else {
            ctx.scheduleDispatch(0);
          }
        }
        ctx.pumpModelQueue();
        ctx.complete();
      }
    });
}
