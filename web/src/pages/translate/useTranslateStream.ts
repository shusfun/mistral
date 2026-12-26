import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { feedbackStore } from "@shared/design-system";
import { ApiError, newTrace, recordUiTrace } from "../../api";
import {
  HISTORY_MAX_ENTRIES,
  evaluateTranslateInput,
  formatRemainingSeconds,
  isNoAvailableSourceError,
  isTranslationStale,
  normalizeDetectedSourceLang,
  pushTranslationHistory,
  resolveDetectedSourceLang,
  type TranslateLimits,
  type TranslatedSnapshot,
  type TranslationHistoryEntry,
} from "../../translate-input";
import {
  applyStreamEvent,
  computeSegmentPlan,
  createStreamId,
  type StreamSegmentItem,
} from "../../translate-stream";
import type {
  CropBox,
  LoadedImage,
  NormalizedCropRect,
  StageProgress,
  TranslateRouting,
} from "./helpers";
import {
  createImageRequestId,
  runImageTranslateRequest,
  type ImageTranslateOptions,
  type PendingCloudConfirm,
} from "./imageTranslate";
import { readTranslateStream } from "./streamTransport";
import { runRetrySegmentRequest } from "./textStream";

export type { ImageTranslateOptions, PendingCloudConfirm };

export function useTranslateStream({
  uiLang,
  en,
  sourceLang,
  sourceText,
  targetLang,
  routing,
  selectedDeployment,
  preserveLines,
  limits,
  ocrInstalled,
  image,
  cropBox,
  onRefresh,
  onSourceTextUpdate,
  onOcrMissing,
  onImageViewChange,
  onCropTranslated,
}: {
  uiLang: "zh-CN" | "en";
  en: boolean;
  sourceLang: string;
  sourceText: string;
  targetLang: string;
  routing: TranslateRouting;
  selectedDeployment: string;
  preserveLines: boolean;
  limits: TranslateLimits;
  ocrInstalled: boolean;
  image: LoadedImage | null;
  cropBox: CropBox | null;
  onRefresh: () => Promise<void>;
  onSourceTextUpdate: (nextText: string, rawBackup: string | null) => void;
  onOcrMissing: () => void;
  onImageViewChange: (view: "original" | "translated") => void;
  onCropTranslated: (rect: NormalizedCropRect) => void;
}) {
  const activeRequest = useRef<{ id: string; controller: AbortController }>(undefined);
  const retryingIndices = useRef<Set<number>>(new Set());
  const retryControllers = useRef<Map<number, AbortController>>(new Map());
  const cloudImageConfirmedRef = useRef(false);
  const renderTrace = useRef<string | undefined>(undefined);
  const stageStartedAtRef = useRef<number | null>(null);

  const [segments, setSegments] = useState<StreamSegmentItem[]>([]);
  const [translatedSnapshot, setTranslatedSnapshot] = useState<TranslatedSnapshot | null>(null);
  const [detectedSourceLang, setDetectedSourceLang] = useState<string | undefined>(undefined);
  const [stageProgress, setStageProgress] = useState<StageProgress | null>(null);
  const [stageElapsedMs, setStageElapsedMs] = useState<number>(0);
  const [ocrMs, setOcrMs] = useState<number | undefined>(undefined);
  const [translating, setTranslating] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [retryingSet, setRetryingSet] = useState<Set<number>>(() => new Set());
  const [retryDeadlines, setRetryDeadlines] = useState<Record<number, number>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [history, setHistory] = useState<TranslationHistoryEntry[]>([]);
  const [noSourceError, setNoSourceError] = useState<string | null>(null);
  const [pendingCloudConfirm, setPendingCloudConfirm] = useState<PendingCloudConfirm | null>(null);

  useEffect(() => {
    if (!stageProgress || !translating) {
      stageStartedAtRef.current = null;
      return;
    }
    if (stageStartedAtRef.current === null) {
      const seed =
        typeof stageProgress.elapsed_ms === "number" &&
        Number.isFinite(stageProgress.elapsed_ms) &&
        stageProgress.elapsed_ms >= 0
          ? stageProgress.elapsed_ms
          : 0;
      stageStartedAtRef.current = Date.now() - seed;
      setStageElapsedMs(seed);
    }
    const timer = setInterval(() => {
      if (stageStartedAtRef.current !== null) {
        setStageElapsedMs(Math.max(0, Date.now() - stageStartedAtRef.current));
      }
    }, 200);
    return () => clearInterval(timer);
  }, [stageProgress, translating]);

  const hasActiveCooldown = useMemo(() => {
    const now = Date.now();
    return Object.values(retryDeadlines).some((deadline) => deadline > now);
  }, [retryDeadlines]);

  useEffect(() => {
    if (!hasActiveCooldown) return;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      setRetryDeadlines((prev) => {
        const remaining: Record<number, number> = {};
        let changed = false;
        for (const k of Object.keys(prev)) {
          const idx = Number(k);
          if (prev[idx] > now) remaining[idx] = prev[idx];
          else changed = true;
        }
        return changed ? remaining : prev;
      });
    }, 250);
    return () => clearInterval(timer);
  }, [hasActiveCooldown]);

  useEffect(() => {
    setCancelled(false);
  }, [sourceText, sourceLang, targetLang, routing, selectedDeployment, preserveLines]);

  useEffect(() => {
    if (segments.length > 0 && renderTrace.current) {
      const translated = segments.some((segment) => segment.translation);
      recordUiTrace(
        renderTrace.current,
        "translation.render",
        translated ? "success" : "failed",
      );
    }
  }, [segments]);

  const isStale = useMemo(() => {
    if (segments.length === 0 || !translatedSnapshot) return false;
    const hasCompleted =
      segments.some((s) => s.status === "done" && Boolean(s.translation)) &&
      !segments.some((s) => s.status === "pending" || s.status === "loading");
    return isTranslationStale(
      { text: sourceText, targetLang, routing, model: selectedDeployment, preserveLines },
      translatedSnapshot,
      { translating, cancelled, hasCompleted },
    );
  }, [
    segments,
    translatedSnapshot,
    translating,
    cancelled,
    sourceText,
    targetLang,
    routing,
    selectedDeployment,
    preserveLines,
  ]);

  const cancelRetries = () => {
    for (const ctrl of retryControllers.current.values()) ctrl.abort();
    retryControllers.current.clear();
    retryingIndices.current.clear();
    setRetryingSet(new Set());
  };

  const cancelTranslation = (clearBanner = false, markCancelled = false) => {
    activeRequest.current?.controller.abort();
    activeRequest.current = undefined;
    setPendingCloudConfirm(null);
    cancelRetries();
    setTranslating(false);
    setCancelled(markCancelled);
    setStageProgress(null);
    setSegments((prev) => {
      let changed = false;
      const next = prev.map((seg) => {
        if (seg.status === "loading") {
          changed = true;
          return { ...seg, status: "pending" as const };
        }
        return seg;
      });
      return changed ? next : prev;
    });
    if (clearBanner) feedbackStore.clearBanner("translate");
  };

  useEffect(() => () => {
    activeRequest.current?.controller.abort();
    cancelRetries();
    feedbackStore.clearBanner("translate");
  }, []);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && (translating || activeRequest.current)) {
        ev.preventDefault();
        cancelTranslation(false, true);
        feedbackStore.setBanner("translate", {
          tone: "info",
          message: en ? "Translation cancelled." : "已取消本次翻译。",
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [translating, en]);

  const resetResults = () => {
    setSegments([]);
    setTranslatedSnapshot(null);
    setDetectedSourceLang(undefined);
    setOcrMs(undefined);
    setRetryDeadlines({});
    setNoSourceError(null);
  };

  const recordHistory = (
    src: string,
    items: StreamSegmentItem[],
    tgt: string,
    detected?: string,
  ) => {
    const joined = items
      .map((s) => s.translation)
      .filter((t): t is string => Boolean(t))
      .join("\n\n");
    if (!src.trim() || !joined.trim()) return;
    setHistory((prev) =>
      pushTranslationHistory(
        prev,
        {
          id: createStreamId(),
          source: src,
          translation: joined,
          targetLang: tgt,
          detectedSourceLang: detected,
          segmentCount: items.length,
          segmentTranslations: items.map((s) => s.translation ?? ""),
          timestamp: Date.now(),
        },
        HISTORY_MAX_ENTRIES,
      ),
    );
  };

  const executeImageTranslate = async (opts?: ImageTranslateOptions) => {
    cancelTranslation(false);
    const request = { id: createImageRequestId(), controller: new AbortController() };
    activeRequest.current = request;
    const isObsolete = () => activeRequest.current !== request;
    await runImageTranslateRequest({
      opts,
      uiLang,
      en,
      sourceLang,
      sourceText,
      targetLang,
      routing,
      selectedDeployment,
      preserveLines,
      ocrInstalled,
      image,
      cropBox,
      cloudImageConfirmed: cloudImageConfirmedRef.current,
      signal: request.controller.signal,
      isObsolete,
      onTraceReady: (trace) => {
        renderTrace.current = trace;
      },
      onTranslating: (value) => {
        setTranslating(value);
        if (!value && !isObsolete()) activeRequest.current = undefined;
      },
      onSegments: setSegments,
      onOcrMs: setOcrMs,
      onDetectedSourceLang: setDetectedSourceLang,
      onCropTranslated,
      onSourceTextUpdate,
      onImageViewChange,
      onSnapshot: setTranslatedSnapshot,
      onRetryDeadlinesClear: () => setRetryDeadlines({}),
      onPendingCloudConfirm: setPendingCloudConfirm,
      onNoSourceError: setNoSourceError,
      onOcrMissing,
      onRefresh,
    });
  };

  const updateRetryDeadlineFromEvent = (ev: {
    index: number;
    error?: string;
    retry_after_seconds?: number;
  }) => {
    if (
      ev.error &&
      typeof ev.retry_after_seconds === "number" &&
      Number.isFinite(ev.retry_after_seconds) &&
      ev.retry_after_seconds > 0
    ) {
      const deadline = Date.now() + Math.ceil(ev.retry_after_seconds) * 1000;
      setRetryDeadlines((prev) => ({ ...prev, [ev.index]: deadline }));
    } else if (!ev.error) {
      setRetryDeadlines((prev) => {
        if (!(ev.index in prev)) return prev;
        const next = { ...prev };
        delete next[ev.index];
        return next;
      });
    }
  };

  const executeTextStream = async (opts?: {
    overrideText?: string;
    overridePreserveLines?: boolean;
  }) => {
    const nextPreserve = opts?.overridePreserveLines ?? preserveLines;
    const textCandidate = opts?.overrideText ?? sourceText;
    const stats = evaluateTranslateInput(textCandidate, { preserveLines: nextPreserve, limits });
    if (stats.segments.length === 0) {
      feedbackStore.setBanner("translate", {
        tone: "warning",
        message: en ? "Type or paste text before translating." : "请先输入或粘贴需要翻译的文字。",
      });
      return;
    }
    if (stats.exceeded.any) return;

    const canReuse =
      translatedSnapshot !== null &&
      translatedSnapshot.targetLang === targetLang &&
      translatedSnapshot.routing === routing &&
      translatedSnapshot.model === selectedDeployment;
    const plan = computeSegmentPlan(stats.segments, segments, canReuse);

    cancelTranslation(true);
    setOcrMs(undefined);
    setRetryDeadlines({});
    setSegments(plan.items);

    const nextSnapshot: TranslatedSnapshot = {
      text: textCandidate,
      targetLang,
      routing,
      model: selectedDeployment,
      preserveLines: nextPreserve,
    };
    if (plan.toTranslate.length === 0) {
      setTranslatedSnapshot(nextSnapshot);
      recordHistory(textCandidate, plan.items, targetLang, detectedSourceLang);
      return;
    }

    const streamId = createStreamId();
    const request = { id: streamId, controller: new AbortController() };
    activeRequest.current = request;
    const obsolete = () => activeRequest.current !== request;
    const trace = newTrace();
    renderTrace.current = trace;

    setTranslating(true);
    setNoSourceError(null);
    setStageProgress(null);
    let working = plan.items;
    let backendDetected: string | undefined;
    let latestDetected = canReuse ? detectedSourceLang : undefined;
    if (!canReuse) setDetectedSourceLang(undefined);

    try {
      recordUiTrace(trace, "translation.stream", "started");
      await readTranslateStream(
        {
          segments: plan.toTranslate,
          source_lang: sourceLang || "auto",
          target_lang: targetLang,
          domain: "*",
          routing,
          model: selectedDeployment,
          stream_id: streamId,
        },
        trace,
        request.controller.signal,
        (ev) => {
          if (obsolete()) return;
          if (ev.type === "stage") {
            setStageProgress({
              state: ev.state,
              stage: ev.stage,
              elapsed_ms: ev.elapsed_ms,
              estimated_ms: ev.estimated_ms,
            });
          } else if (ev.type === "segment") {
            working = applyStreamEvent(working, ev);
            setSegments(working);
            updateRetryDeadlineFromEvent(ev);
            const segDetected = normalizeDetectedSourceLang(ev.detected_source_lang);
            if (segDetected) {
              backendDetected = segDetected;
              latestDetected = resolveDetectedSourceLang(sourceLang, backendDetected, latestDetected);
              setDetectedSourceLang(latestDetected);
            }
          } else if (ev.type === "done") {
            setStageProgress(null);
            const resolved = resolveDetectedSourceLang(
              sourceLang,
              backendDetected,
              ev.detected_source_lang ?? latestDetected,
            );
            if (resolved) {
              latestDetected = resolved;
              setDetectedSourceLang(resolved);
            }
          }
        },
        () => void onRefresh().catch(() => {}),
      );
      if (obsolete()) return;
      setTranslatedSnapshot(nextSnapshot);
      setStageProgress(null);
      if (working.some((seg) => seg.translation)) {
        recordHistory(textCandidate, working, targetLang, latestDetected);
      }
      void onRefresh().catch(() => {});
    } catch (error) {
      if (!obsolete()) {
        if (error instanceof ApiError && error.message === "cancelled") {
          // ignored
        } else if (error instanceof ApiError && isNoAvailableSourceError(error.message)) {
          feedbackStore.clearBanner("translate");
          setNoSourceError(error.message);
        } else {
          feedbackStore.reportError("translate", error, uiLang);
        }
        setSegments((prev) =>
          prev.map((seg) => (seg.status === "loading" ? { ...seg, status: "pending" } : seg)),
        );
      }
    } finally {
      if (!obsolete()) {
        activeRequest.current = undefined;
        setTranslating(false);
        setStageProgress(null);
      }
    }
  };

  const retrySegment = async (seg: StreamSegmentItem) => {
    if (retryingIndices.current.has(seg.index) || isStale) return;
    if (formatRemainingSeconds(retryDeadlines[seg.index], Date.now()) > 0) return;
    retryingIndices.current.add(seg.index);
    setRetryingSet(new Set(retryingIndices.current));

    const controller = new AbortController();
    retryControllers.current.set(seg.index, controller);
    setSegments((prev) =>
      prev.map((item) =>
        item.index === seg.index
          ? { ...item, status: "loading", error: undefined, retry_after_seconds: undefined }
          : item,
      ),
    );

    try {
      await runRetrySegmentRequest({
        seg,
        sourceLang,
        targetLang,
        routing,
        selectedDeployment,
        signal: controller.signal,
        onSegmentEvent: setSegments,
        onRetryDeadline: updateRetryDeadlineFromEvent,
        onDetectedSourceLang: setDetectedSourceLang,
        onRefresh,
      });
    } finally {
      retryControllers.current.delete(seg.index);
      retryingIndices.current.delete(seg.index);
      setRetryingSet(new Set(retryingIndices.current));
    }
  };

  const confirmCloudImage = () => {
    if (!pendingCloudConfirm) return;
    const { opts, textCandidate, previousResult } = pendingCloudConfirm;
    cloudImageConfirmedRef.current = true;
    setPendingCloudConfirm(null);
    void executeImageTranslate({
      ...opts,
      overrideText: textCandidate,
      confirmCloudImage: true,
      previousResult,
    });
  };

  return {
    segments,
    setSegments,
    setTranslatedSnapshot,
    detectedSourceLang,
    setDetectedSourceLang,
    stageProgress,
    stageElapsedMs,
    ocrMs,
    translating,
    retryingSet,
    retryDeadlines,
    nowMs,
    history,
    setHistory,
    noSourceError,
    setNoSourceError,
    pendingCloudConfirm,
    isStale,
    cancelTranslation,
    resetResults,
    executeTextStream,
    executeImageTranslate,
    retrySegment,
    confirmCloudImage,
  };
}
