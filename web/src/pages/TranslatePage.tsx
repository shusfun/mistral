import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import {
  Button,
  CopyButton,
  FeedbackBanner,
  IconCamera,
  IconClose,
  IconDownload,
  IconImage,
  IconRefresh,
  IconTranslate,
  IconTrash,
  SegmentedControl,
  Select,
  Textarea,
  confirmAction,
  feedbackStore,
  formatBytes,
  resolveError,
  runTracked,
  useFeedbackStore,
} from "@shared/design-system";
import { rebuildParagraphs } from "@shared/paragraph-rebuild";
import sharedRules from "@shared/translation-rules.json";
import {
  ApiError,
  api,
  childTrace,
  isDesktopMode,
  nativeCommand,
  newTrace,
  recordUiTrace,
} from "../api";
import { toUiLang, type ManagerLocale } from "../i18n";
import {
  ImageOverlayLayer,
  type ImageOverlay,
  type ImageView,
} from "../components/ImageTranslation";
import {
  DEFAULT_TRANSLATE_LIMITS,
  HISTORY_MAX_ENTRIES,
  applyStreamEvent,
  computeSegmentPlan,
  createStreamId,
  evaluateTranslateInput,
  formatDetectedSourceLabel,
  isTranslationStale,
  normalizeDetectedSourceLang,
  normalizeLimits,
  normalizeSwappableLang,
  parseNdjsonChunk,
  pushTranslationHistory,
  resolveDetectedSourceLang,
  type StreamEvent,
  type StreamSegmentItem,
  type TranslateLimits,
  type TranslatedSnapshot,
  type TranslationHistoryEntry,
} from "../translate-input";
import type {
  DesktopTranslateResponse,
  RouteId,
  StatusResponse,
} from "../types";
import { Tag } from "../ui/primitives";

interface CropBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface NormalizedCropRect {
  nx0: number;
  ny0: number;
  nx1: number;
  ny1: number;
}

type ResultDisplayMode = "bilingual" | "translation";

interface ImageTranslateOptions {
  useEditedTextOnly?: boolean;
  overridePreserveLines?: boolean;
  overrideText?: string;
  decoded?: HTMLImageElement;
  confirmCloudImage?: boolean;
  previousResult?: DesktopTranslateResponse;
}

interface StageProgress {
  state: string;
  stage?: string;
  elapsed_ms?: number;
  estimated_ms?: number;
}

const fullImage: NormalizedCropRect = { nx0: 0, ny0: 0, nx1: 1, ny1: 1 };
const maxImageBytes = 16 * 1024 * 1024;
const maxImagePixels = 32 * 1024 * 1024;
const maxOcrSide = 4096;

function IconSwap({ size = 14 }: { size?: number }) {
  return (
    <svg
      class="ds-icon"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M3 5.5h10L10.5 3" />
      <path d="M13 10.5H3L5.5 13" />
    </svg>
  );
}

function IconClock({ size = 14 }: { size?: number }) {
  return (
    <svg
      class="ds-icon"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3l2 1.5" />
    </svg>
  );
}

export function TranslatePage({
  data,
  locale,
  active = true,
  pendingScreenshot,
  onClearPendingScreenshot,
  onRefresh,
  onNavigate,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
  active?: boolean;
  pendingScreenshot: { src: string; trace?: string } | null;
  onClearPendingScreenshot: () => void;
  onRefresh: () => Promise<void>;
  onNavigate: (route: RouteId) => void;
}) {
  void active;
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";

  const fileInputRef = useRef<HTMLInputElement>(null);
  const historyWrapRef = useRef<HTMLDivElement>(null);
  const imageLoad = useRef(0);
  const activeRequest = useRef<{
    id: string;
    controller: AbortController;
  }>(undefined);
  const retryingIndices = useRef<Set<number>>(new Set());
  const retryControllers = useRef<Map<number, AbortController>>(new Map());
  const composing = useRef(false);
  const confirmation = useRef<(() => void) | undefined>(undefined);
  // Strictly in-memory confirmation per page load (never persisted to storage/URL).
  const cloudImageConfirmedRef = useRef(false);
  const renderTrace = useRef<string | undefined>(undefined);
  const cropPointer = useRef<number | undefined>(undefined);

  // Source, translation & recent 5 history strictly stay in component memory only.
  const [sourceText, setSourceText] = useState("");
  const [rawInputBackup, setRawInputBackup] = useState<string | null>(null);
  const [preserveLines, setPreserveLines] = useState(false);
  const [displayMode, setDisplayMode] =
    useState<ResultDisplayMode>("bilingual");

  const [limits, setLimits] = useState<TranslateLimits>(DEFAULT_TRANSLATE_LIMITS);
  const [targetLang, setTargetLang] = useState(
    () => data.settings.default_target_lang || "zh-CN",
  );
  const [routing, setRouting] = useState<
    "local-first" | "local-only" | "cloud-only"
  >("local-first");
  const [selectedDeployment, setSelectedDeployment] = useState("");

  const [segments, setSegments] = useState<StreamSegmentItem[]>([]);
  const [translatedSnapshot, setTranslatedSnapshot] =
    useState<TranslatedSnapshot | null>(null);
  const [detectedSourceLang, setDetectedSourceLang] = useState<string | undefined>(
    undefined,
  );
  const [stageProgress, setStageProgress] = useState<StageProgress | null>(null);
  const [ocrMs, setOcrMs] = useState<number | undefined>(undefined);
  const [translating, setTranslating] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [retryingSet, setRetryingSet] = useState<Set<number>>(() => new Set());
  const [history, setHistory] = useState<TranslationHistoryEntry[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);

  const [image, setImage] = useState<{
    src: string;
    aspect: number;
    trace: string;
    decoded: HTMLImageElement;
  } | null>(null);
  const [imageView, setImageView] = useState<ImageView>("translated");
  const imageDataUrl = image?.src;
  const [cropBox, setCropBox] = useState<CropBox | null>(null);
  const [lastTranslatedCrop, setLastTranslatedCrop] =
    useState<NormalizedCropRect>(fullImage);

  const hasCloudChannel = (data.channels || []).some(
    (c) => c.enabled && (c.has_key || c.kind === "llm"),
  );

  // Load C4 limits from /api/v1/capabilities once, falling back to 8000 / 256 / 64000.
  useEffect(() => {
    let cancelled = false;
    api<{ limits?: Partial<TranslateLimits> }>("/api/v1/capabilities")
      .then((res) => {
        if (!cancelled && res?.limits) {
          setLimits(normalizeLimits(res.limits));
        }
      })
      .catch(() => {
        // Keep contract defaults when capabilities cannot be reached.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!historyOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (!historyWrapRef.current?.contains(ev.target as Node)) {
        setHistoryOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setHistoryOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [historyOpen]);

  const inputStats = useMemo(
    () => evaluateTranslateInput(sourceText, { preserveLines, limits }),
    [sourceText, preserveLines, limits],
  );

  // 取消后一旦改了原文或翻译设置，就恢复「原文已改」提示，旧译文照常变淡。
  useEffect(() => {
    setCancelled(false);
  }, [sourceText, targetLang, routing, selectedDeployment, preserveLines]);

  const isStale = useMemo(() => {
    if (segments.length === 0 || !translatedSnapshot) return false;
    const hasCompleted =
      segments.some((s) => s.status === "done" && Boolean(s.translation)) &&
      !segments.some((s) => s.status === "pending" || s.status === "loading");
    return isTranslationStale(
      {
        text: sourceText,
        targetLang,
        routing,
        model: selectedDeployment,
        preserveLines,
      },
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

  const fullTranslatedText = useMemo(
    () =>
      segments
        .map((segment) => segment.translation)
        .filter((t): t is string => Boolean(t))
        .join("\n\n"),
    [segments],
  );

  const cancelRetries = () => {
    for (const ctrl of retryControllers.current.values()) ctrl.abort();
    retryControllers.current.clear();
    retryingIndices.current.clear();
    setRetryingSet(new Set());
  };

  const cancelTranslation = (clearBanner = false, markCancelled = false) => {
    activeRequest.current?.controller.abort();
    activeRequest.current = undefined;
    confirmation.current = undefined;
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

  const resetImageResult = () => {
    cancelTranslation(true);
    composing.current = false;
    cropPointer.current = undefined;
    setCropBox(null);
    setLastTranslatedCrop(fullImage);
    setSegments([]);
    setTranslatedSnapshot(null);
    setDetectedSourceLang(undefined);
    setOcrMs(undefined);
    setSourceText("");
    setRawInputBackup(null);
    setImageView("translated");
  };

  const loadImage = async (
    read: () => Promise<string | undefined>,
    trace = newTrace(),
  ) => {
    const loadID = ++imageLoad.current;
    cancelTranslation(true);
    const started = performance.now();
    recordUiTrace(trace, "image.load", "started");
    try {
      const src = await read();
      if (!src || loadID !== imageLoad.current) {
        recordUiTrace(
          trace,
          "image.load",
          "cancelled",
          performance.now() - started,
        );
        return;
      }
      if (src.length > Math.ceil(maxImageBytes / 3) * 4 + 128) {
        throw new ApiError("ocr_image_too_large", 0);
      }
      const decoded = new Image();
      decoded.src = src;
      await decoded.decode();
      if (loadID !== imageLoad.current) {
        recordUiTrace(
          trace,
          "image.decode",
          "cancelled",
          performance.now() - started,
        );
        return;
      }
      if (decoded.naturalWidth * decoded.naturalHeight > maxImagePixels) {
        throw new ApiError("ocr_image_too_large", 0);
      }
      resetImageResult();
      setImage({
        src,
        aspect: decoded.naturalWidth / decoded.naturalHeight,
        trace,
        decoded,
      });
      recordUiTrace(
        trace,
        "image.decode",
        "success",
        performance.now() - started,
      );
    } catch (error) {
      recordUiTrace(trace, "image.load", "failed", performance.now() - started);
      if (loadID !== imageLoad.current) return;
      feedbackStore.setBanner("translate", {
        tone: "error",
        message:
          error instanceof DOMException
            ? en
              ? "Could not read this image."
              : "无法读取这张图片。"
            : resolveError(error, uiLang).message,
      });
    }
  };

  useEffect(() => {
    if (!pendingScreenshot) return;
    void loadImage(async () => pendingScreenshot.src, pendingScreenshot.trace);
    onClearPendingScreenshot();
  }, [pendingScreenshot]);

  useEffect(
    () => () => {
      imageLoad.current++;
      activeRequest.current?.controller.abort();
      cancelRetries();
      confirmation.current = undefined;
      feedbackStore.clearBanner("translate");
    },
    [],
  );

  // Escape cancels an ongoing translation without clearing source text.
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

  const readFileAsDataUrl = (file: File) =>
    void loadImage(() => {
      if (file.size > maxImageBytes) {
        throw new ApiError("ocr_image_too_large", 0);
      }
      return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onload = () =>
          typeof reader.result === "string"
            ? resolve(reader.result)
            : reject(new DOMException());
        reader.readAsDataURL(file);
      });
    });

  const handlePaste = (e: ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) {
          e.preventDefault();
          readFileAsDataUrl(f);
          return;
        }
      }
    }
  };

  const extractCroppedImage = (
    decoded?: HTMLImageElement,
  ): {
    base64?: string;
    normRect: NormalizedCropRect;
  } => {
    if (!imageDataUrl) return { normRect: fullImage };
    const img = decoded ?? image?.decoded;
    if (!img || !img.naturalWidth) throw new ApiError("ocr_failed", 0);
    const crop = decoded ? null : cropBox;
    const normRect = crop
      ? {
          nx0: Math.min(crop.x0, crop.x1),
          ny0: Math.min(crop.y0, crop.y1),
          nx1: Math.max(crop.x0, crop.x1),
          ny1: Math.max(crop.y0, crop.y1),
        }
      : fullImage;
    const width = (normRect.nx1 - normRect.nx0) * img.naturalWidth;
    const height = (normRect.ny1 - normRect.ny0) * img.naturalHeight;
    if (
      !crop &&
      Math.max(width, height) <= maxOcrSide &&
      imageDataUrl.length < maxImageBytes
    ) {
      return { base64: imageDataUrl, normRect };
    }
    const scale = Math.min(1, maxOcrSide / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new ApiError("ocr_failed", 0);
    ctx.drawImage(
      img,
      normRect.nx0 * img.naturalWidth,
      normRect.ny0 * img.naturalHeight,
      width,
      height,
      0,
      0,
      canvas.width,
      canvas.height,
    );
    let base64 = canvas.toDataURL("image/png");
    if (base64.length >= maxImageBytes) {
      base64 = canvas.toDataURL("image/jpeg", 0.9);
    }
    return { base64, normRect };
  };

  const handleCaptureScreen = () =>
    runTracked(
      { key: "translate:capture", scope: "translate", lang: uiLang },
      async () => {
        const trace = newTrace();
        await loadImage(
          async () =>
            (
              await nativeCommand<{ image_base64: string }>(
                "capture-screen",
                "",
                trace,
              )
            ).image_base64,
          trace,
        );
      },
    );

  const handleInstallOcr = () =>
    runTracked(
      { key: "translate:ocr-install", scope: "translate", lang: uiLang },
      async () => {
        const ok = await confirmAction({
          message: en
            ? `Download and install local RapidOCR (~${formatBytes(data.ocr.download_bytes, uiLang)})?`
            : `确认下载并安装本地离线 OCR 引擎（RapidOCR PP-OCRv4，约 ${formatBytes(data.ocr.download_bytes, uiLang)}）？`,
          lang: uiLang,
        });
        if (!ok) return;
        await api("/api/v1/ocr/install", {});
        await onRefresh();
        feedbackStore.setBanner("translate", {
          tone: "info",
          message: en
            ? "Downloading local OCR runtime in background…"
            : "正在后台下载本地 OCR 运行时，可在「任务记录」查看进度。",
        });
      },
    );

  const showOcrMissingBanner = () => {
    feedbackStore.setBanner("translate", {
      tone: "warning",
      message: en
        ? "Local OCR runtime is not installed. Install it to recognize and translate images or screenshots."
        : "尚未安装本地 OCR 引擎，安装后才能识别并翻译图片或截图。",
      actionLabel: en ? "Install OCR" : "安装 OCR",
      onAction: () => void handleInstallOcr(),
    });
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

  const readStreamResponse = async (
    body: Record<string, unknown>,
    trace: string,
    signal: AbortSignal,
    onEvent: (event: StreamEvent) => void,
  ) => {
    const span = childTrace(trace);
    let response: Response;
    try {
      response = await fetch("/api/v1/translate/stream", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Mistral-UI": "1",
          traceparent: span,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err: any) {
      if (err?.name === "AbortError" || signal.aborted) {
        throw new ApiError("cancelled", 0);
      }
      throw new ApiError("networkError", 0, err?.message);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let code = response.status === 401 ? "invalid_token" : `HTTP_${response.status}`;
      let detail: string | undefined;
      if (text) {
        try {
          const parsed = JSON.parse(text);
          code =
            (typeof parsed?.error === "string"
              ? parsed.error
              : parsed?.error?.code) || code;
          detail = parsed?.error?.detail;
        } catch {
          // keep fallback HTTP error code
        }
      }
      if (response.status === 401) {
        void onRefresh().catch(() => {});
      }
      throw new ApiError(code, response.status, detail);
    }

    if (!response.body) {
      throw new ApiError("invalid_response", response.status);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const handleLine = (line: string) => {
      let ev: StreamEvent;
      try {
        ev = JSON.parse(line) as StreamEvent;
      } catch {
        return;
      }
      if (ev && typeof ev === "object" && "type" in ev) {
        onEvent(ev);
      }
    };

    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const decoded = decoder.decode(value, { stream: true });
        const parsed = parseNdjsonChunk(buffer, decoded);
        buffer = parsed.rest;
        for (const line of parsed.lines) handleLine(line);
      }
      const tail = buffer + decoder.decode();
      if (tail.trim()) handleLine(tail.trim());
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // reader may already be released after abort
      }
    }
  };

  // Image/OCR translation continues to use POST /api/v1/translate (C5).
  const executeImageTranslate = async (opts?: ImageTranslateOptions) => {
    const useEditedTextOnly = !!opts?.useEditedTextOnly;
    const nextPreserve = opts?.overridePreserveLines ?? preserveLines;
    const textCandidate = opts?.overrideText ?? sourceText;

    cancelTranslation(false);
    const requestId = createStreamId();
    const controller = new AbortController();
    const request = { id: requestId, controller };
    activeRequest.current = request;
    const obsolete = () => activeRequest.current !== request;
    const trace = opts?.decoded && image ? image.trace : newTrace();

    try {
      const cropped = useEditedTextOnly
        ? { base64: undefined, normRect: fullImage }
        : extractCroppedImage(opts?.decoded);
      const finalImg = cropped.base64;

      if (!finalImg && !textCandidate.trim()) {
        feedbackStore.setBanner("translate", {
          tone: "warning",
          message: en
            ? "Paste text or provide an image/screenshot first."
            : "请先输入或粘贴需要翻译的内容。",
        });
        return;
      }
      if (finalImg && !data.ocr.installed) {
        showOcrMissingBanner();
        return;
      }

      const confirmCloud =
        opts?.confirmCloudImage ?? cloudImageConfirmedRef.current;
      feedbackStore.clearBanner("translate");
      setTranslating(true);
      recordUiTrace(trace, "translation.image", "started");

      const res = await api<DesktopTranslateResponse>(
        "/api/v1/translate",
        {
          text: finalImg ? "" : textCandidate,
          image_base64: finalImg || "",
          source_lang: "auto",
          target_lang: targetLang,
          routing,
          model: selectedDeployment,
          preserve_lines: nextPreserve,
          ready_only: false,
          ocr_derived: !!image && useEditedTextOnly,
          confirm_cloud_image: confirmCloud,
        },
        { trace, signal: controller.signal },
      );
      if (obsolete()) return;

      renderTrace.current = trace;
      const previous = opts?.previousResult;
      const mergedSegments = res.segments.map((segment, index) => {
        const earlier = previous?.segments[index];
        return !segment.translation &&
          earlier?.translation &&
          earlier.source === segment.source
          ? earlier
          : segment;
      });
      const nextItems: StreamSegmentItem[] = mergedSegments.map((seg, index) => ({
        index,
        source: seg.source,
        raw_source: seg.raw_source,
        box: seg.box,
        lines: seg.lines,
        translation: seg.translation,
        channel: seg.channel,
        source_kind: seg.source_kind,
        error: seg.error,
        status: seg.translation ? "done" : seg.error ? "error" : "pending",
      }));

      setSegments(nextItems);
      setOcrMs(res.ocr_ms);
      setDetectedSourceLang(
        resolveDetectedSourceLang("auto", res.detected_source_lang, previous?.detected_source_lang),
      );
      if (finalImg) {
        setLastTranslatedCrop(cropped.normRect);
        const nextSrc = nextPreserve
          ? res.ocr_raw_text || res.ocr_text || ""
          : res.ocr_text || "";
        setSourceText(nextSrc);
        setRawInputBackup(res.ocr_raw_text || res.ocr_text || null);
        setImageView("translated");
        setTranslatedSnapshot({
          text: nextSrc,
          targetLang,
          routing,
          model: selectedDeployment,
          preserveLines: nextPreserve,
        });
      } else {
        if (image) setImageView("original");
        setTranslatedSnapshot({
          text: textCandidate,
          targetLang,
          routing,
          model: selectedDeployment,
          preserveLines: nextPreserve,
        });
      }

      const firstFailure = mergedSegments.find((segment) => segment.error)?.error;
      if (res.cloud_confirmation_required) {
        const confirm = () => {
          if (confirmation.current !== confirm) return;
          cloudImageConfirmedRef.current = true;
          void executeImageTranslate({
            ...opts,
            overrideText: textCandidate,
            confirmCloudImage: true,
            previousResult: res,
          });
        };
        confirmation.current = confirm;
        feedbackStore.setBanner("translate", {
          tone: "warning",
          message: en
            ? "Allow recognized text to be sent to your configured cloud service? (Asked once per launch.)"
            : "允许将需要云端翻译的识别文字发给已配置的云端服务吗？（本次运行仅询问一次）",
          actionLabel: en ? "Allow cloud translation" : "允许云端翻译",
          onAction: confirm,
        });
      } else if (
        firstFailure &&
        !mergedSegments.some((segment) => segment.translation)
      ) {
        feedbackStore.reportError("translate", firstFailure, uiLang);
      } else if (res.fallback_reason) {
        const fb = resolveError(res.fallback_reason, uiLang);
        feedbackStore.setBanner("translate", {
          tone: "info",
          message: en
            ? `Local model unavailable (${fb.message}); translated via cloud fallback.`
            : `本地模型暂不可用（${fb.message}），已回退云端完成翻译。`,
        });
      } else {
        feedbackStore.clearBanner("translate");
      }
      void onRefresh().catch(() => {});
    } catch (error) {
      if (!obsolete()) {
        if (error instanceof ApiError && error.message === "ocr_not_installed") {
          showOcrMissingBanner();
        } else {
          feedbackStore.reportError("translate", error, uiLang);
        }
      }
    } finally {
      if (!obsolete()) {
        activeRequest.current = undefined;
        setTranslating(false);
      }
    }
  };

  // Text translation uses POST /api/v1/translate/stream (C5).
  const executeTextStream = async (opts?: {
    overrideText?: string;
    overridePreserveLines?: boolean;
  }) => {
    const nextPreserve = opts?.overridePreserveLines ?? preserveLines;
    const textCandidate = opts?.overrideText ?? sourceText;
    const stats = evaluateTranslateInput(textCandidate, {
      preserveLines: nextPreserve,
      limits,
    });

    if (stats.segments.length === 0) {
      feedbackStore.setBanner("translate", {
        tone: "warning",
        message: en
          ? "Type or paste text before translating."
          : "请先输入或粘贴需要翻译的文字。",
      });
      return;
    }
    if (stats.exceeded.any) {
      return;
    }

    const canReuse =
      translatedSnapshot !== null &&
      translatedSnapshot.targetLang === targetLang &&
      translatedSnapshot.routing === routing &&
      translatedSnapshot.model === selectedDeployment;

    const plan = computeSegmentPlan(stats.segments, segments, canReuse);

    cancelTranslation(true);
    setOcrMs(undefined);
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
    const controller = new AbortController();
    const request = { id: streamId, controller };
    activeRequest.current = request;
    const obsolete = () => activeRequest.current !== request;
    const trace = newTrace();
    renderTrace.current = trace;

    setTranslating(true);
    setStageProgress(null);
    let working = plan.items;
    let backendDetected: string | undefined;
    let latestDetected = canReuse ? detectedSourceLang : undefined;
    if (!canReuse) setDetectedSourceLang(undefined);

    try {
      recordUiTrace(trace, "translation.stream", "started");
      await readStreamResponse(
        {
          segments: plan.toTranslate,
          source_lang: "auto",
          target_lang: targetLang,
          domain: "*",
          routing,
          model: selectedDeployment,
          stream_id: streamId,
        },
        trace,
        controller.signal,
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
            const segDetected = normalizeDetectedSourceLang(ev.detected_source_lang);
            if (segDetected) {
              backendDetected = segDetected;
              latestDetected = resolveDetectedSourceLang("auto", backendDetected, latestDetected);
              setDetectedSourceLang(latestDetected);
            }
          } else if (ev.type === "done") {
            setStageProgress(null);
            const resolved = resolveDetectedSourceLang(
              "auto",
              backendDetected,
              ev.detected_source_lang ?? latestDetected,
            );
            if (resolved) {
              latestDetected = resolved;
              setDetectedSourceLang(resolved);
            }
          }
        },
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
        if (!(error instanceof ApiError && error.message === "cancelled")) {
          feedbackStore.reportError("translate", error, uiLang);
        }
        setSegments((prev) =>
          prev.map((seg) =>
            seg.status === "loading" ? { ...seg, status: "pending" } : seg,
          ),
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
    if (retryingIndices.current.has(seg.index)) return;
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

    const streamId = createStreamId();
    const trace = newTrace();
    let backendDetected: string | undefined;
    try {
      await readStreamResponse(
        {
          segments: [{ index: seg.index, source: seg.source, priority: 0 }],
          source_lang: "auto",
          target_lang: targetLang,
          domain: "*",
          routing,
          model: selectedDeployment,
          stream_id: streamId,
        },
        trace,
        controller.signal,
        (ev) => {
          if (ev.type === "segment") {
            setSegments((prev) => applyStreamEvent(prev, ev));
            const segDetected = normalizeDetectedSourceLang(ev.detected_source_lang);
            if (segDetected) {
              backendDetected = segDetected;
              setDetectedSourceLang((cur) => resolveDetectedSourceLang("auto", segDetected, cur));
            }
          } else if (ev.type === "done") {
            const resolved = resolveDetectedSourceLang("auto", backendDetected, ev.detected_source_lang);
            if (resolved) {
              setDetectedSourceLang((cur) =>
                resolveDetectedSourceLang("auto", backendDetected, cur || resolved),
              );
            }
          }
        },
      );
    } catch (error) {
      if (!(error instanceof ApiError && error.message === "cancelled")) {
        setSegments((prev) =>
          prev.map((item) =>
            item.index === seg.index
              ? {
                  ...item,
                  status: "error",
                  error:
                    error instanceof ApiError ? error.message : "translation_failed",
                }
              : item,
          ),
        );
      }
    } finally {
      retryControllers.current.delete(seg.index);
      retryingIndices.current.delete(seg.index);
      setRetryingSet(new Set(retryingIndices.current));
    }
  };

  // Auto-start image/screenshot translation in ALL routing modes (item 1).
  useEffect(() => {
    if (!image) return;
    if (!data.ocr.installed) {
      showOcrMissingBanner();
      return;
    }
    void executeImageTranslate({ decoded: image.decoded });
  }, [image]);

  const updateText = (value: string) => {
    setSourceText(value);
    setRawInputBackup(value);
    if (!value.trim()) {
      cancelTranslation(true);
      setSegments([]);
      setTranslatedSnapshot(null);
      setDetectedSourceLang(undefined);
      setOcrMs(undefined);
    }
  };

  const handleTogglePreserveLines = (next: boolean) => {
    setPreserveLines(next);
    if (imageDataUrl && segments.length > 0) {
      void executeImageTranslate({ overridePreserveLines: next });
      return;
    }
    const baseRaw = rawInputBackup ?? sourceText;
    if (baseRaw.trim()) {
      const preview = rebuildParagraphs(baseRaw, { preserveLineBreaks: next });
      const sep = next ? "\n" : "\n\n";
      setSourceText(preview.map((p) => p.merged).join(sep));
    }
  };

  const handleSwapLanguages = () => {
    if (!fullTranslatedText) return;
    cancelTranslation(true);
    const nextSource = fullTranslatedText;
    const mappedDetected = normalizeSwappableLang(detectedSourceLang);
    const nextTarget =
      mappedDetected ||
      (targetLang.toLowerCase().startsWith("zh") ? "en" : "zh-CN");
    setSourceText(nextSource);
    setRawInputBackup(nextSource);
    setTargetLang(nextTarget);
    setDetectedSourceLang(undefined);
    // Keep old right-hand result visible and dimmed (stale) until user clicks Translate.
  };

  const restoreHistoryEntry = (entry: TranslationHistoryEntry) => {
    cancelTranslation(true);
    setHistoryOpen(false);
    setSourceText(entry.source);
    setRawInputBackup(entry.source);
    setTargetLang(entry.targetLang);
    setDetectedSourceLang(entry.detectedSourceLang);
    const srcParas = rebuildParagraphs(entry.source, {
      preserveLineBreaks: preserveLines,
    });
    const aligned = entry.segmentTranslations;
    const nextItems: StreamSegmentItem[] =
      aligned && aligned.length === srcParas.length
        ? srcParas.map((p, idx) => ({
            index: idx,
            source: p.merged,
            raw_source: p.raw,
            translation: p.verbatim ? p.raw : aligned[idx],
            channel: p.verbatim ? "verbatim" : "cache",
            source_kind: p.verbatim ? "verbatim" : undefined,
            status: "done",
          }))
        : entry.translation
            .split(/\n{2,}/)
            .filter(Boolean)
            .map((trans, idx) => ({
              index: idx,
              source: srcParas[idx]?.merged || entry.source,
              raw_source: srcParas[idx]?.raw || entry.source,
              translation: trans,
              channel: "cache",
              status: "done",
            }));
    setSegments(nextItems);
    setTranslatedSnapshot({
      text: entry.source,
      targetLang: entry.targetLang,
      routing,
      model: selectedDeployment,
      preserveLines,
    });
  };

  const imageTranslations: ImageOverlay[] = [];
  const { nx0, ny0, nx1, ny1 } = lastTranslatedCrop;
  const mapNormPoint = (x: number, y: number): [number, number] => [
    nx0 + x * (nx1 - nx0),
    ny0 + y * (ny1 - ny0),
  ];
  const validNormBox = (b: unknown): b is [number, number, number, number] =>
    Array.isArray(b) &&
    b.length === 4 &&
    b.every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1) &&
    b[2] > b[0] &&
    b[3] > b[1];

  for (const { box, lines, source, raw_source, translation, source_kind, channel } of segments) {
    if (
      source_kind === "verbatim" ||
      channel === "verbatim" ||
      !translation ||
      !validNormBox(box)
    ) {
      continue;
    }
    const mappedLines = Array.isArray(lines)
      ? lines
          .filter((ln) => ln && validNormBox(ln.box))
          .map((ln) => {
            const p0 = mapNormPoint(ln.box[0], ln.box[1]);
            const p1 = mapNormPoint(ln.box[2], ln.box[3]);
            const mapped: NonNullable<ImageOverlay["lines"]>[number] = {
              box: [p0[0], p0[1], p1[0], p1[1]],
            };
            if (
              Array.isArray(ln.quad) &&
              ln.quad.length === 4 &&
              ln.quad.every(
                (pt) =>
                  Array.isArray(pt) &&
                  pt.length === 2 &&
                  Number.isFinite(pt[0]) &&
                  Number.isFinite(pt[1]) &&
                  pt[0] >= 0 &&
                  pt[0] <= 1 &&
                  pt[1] >= 0 &&
                  pt[1] <= 1,
              )
            ) {
              mapped.quad = [
                mapNormPoint(ln.quad[0][0], ln.quad[0][1]),
                mapNormPoint(ln.quad[1][0], ln.quad[1][1]),
                mapNormPoint(ln.quad[2][0], ln.quad[2][1]),
                mapNormPoint(ln.quad[3][0], ln.quad[3][1]),
              ];
            }
            if (typeof ln.angle === "number" && Number.isFinite(ln.angle) && ln.angle !== 0) {
              mapped.angle = ln.angle;
            }
            return mapped;
          })
      : undefined;
    imageTranslations.push({
      box: [
        nx0 + box[0] * (nx1 - nx0),
        ny0 + box[1] * (ny1 - ny0),
        nx0 + box[2] * (nx1 - nx0),
        ny0 + box[3] * (ny1 - ny0),
      ],
      lines: mappedLines && mappedLines.length > 0 ? mappedLines : undefined,
      text: translation,
      sourceLines: Math.max(
        1,
        (raw_source || source).split(/\r\n?|\n/).filter((line) => line.trim())
          .length,
      ),
    });
  }

  const previewLabel = en ? "Open in new window" : "独立预览";
  const openImagePreview = async () => {
    if (!image) return;
    const trace = newTrace();
    try {
      await nativeCommand(
        "open-image-preview",
        JSON.stringify({
          src: image.src,
          overlays: imageTranslations,
          view: imageView,
          theme: document.documentElement.dataset.theme || "system",
          lang: uiLang,
        }),
        trace,
      );
    } catch {
      feedbackStore.setBanner("translate", {
        tone: "error",
        message: en ? "Could not open the image preview." : "无法打开图片预览。",
      });
    }
  };

  const cropPoint = (event: PointerEvent, stage: HTMLDivElement) => {
    const rect = stage.getBoundingClientRect();
    const clamp = (value: number) => Math.max(0, Math.min(1, value));
    return {
      x: clamp((event.clientX - rect.left) / rect.width),
      y: clamp((event.clientY - rect.top) / rect.height),
    };
  };

  const channelLabel = (seg: StreamSegmentItem) => {
    if (seg.source_kind === "verbatim" || seg.channel === "verbatim") {
      return en ? "Code" : "代码";
    }
    if (seg.source_kind === "user" || seg.channel === "revision") {
      return en ? "Revision" : "修订";
    }
    if (seg.source_kind?.startsWith("pack:") || seg.channel === "dictionary") {
      return en ? "Dict" : "词库";
    }
    if (seg.source_kind === "term") {
      return en ? "Term" : "术语";
    }
    switch (seg.channel) {
      case "local":
        return en ? "Local" : "本地";
      case "cloud":
        return en ? "Cloud" : "云端";
      case "cache":
        return en ? "Cache" : "缓存";
      default:
        return seg.channel || "—";
    }
  };

  const formatLimitSummary = () => {
    if (inputStats.segments.length === 0) {
      return en
        ? `Store: ${data.translation_store?.pack_entries ?? 0} dict · ${data.translation_store?.revisions ?? 0} rev · ${data.translation_store?.model_entries ?? 0} cache`
        : `词库 ${data.translation_store?.pack_entries ?? 0} 条 · 修订 ${data.translation_store?.revisions ?? 0} 条 · 缓存 ${data.translation_store?.model_entries ?? 0} 条`;
    }
    const segPart =
      inputStats.nearLimit.segments || inputStats.exceeded.segments
        ? en
          ? `${inputStats.segmentCount}/${inputStats.limits.max_segments} seg`
          : `${inputStats.segmentCount}/${inputStats.limits.max_segments} 段`
        : en
          ? `${inputStats.segmentCount} seg`
          : `${inputStats.segmentCount} 段`;
    const charPart =
      inputStats.nearLimit.totalChars || inputStats.exceeded.totalChars
        ? en
          ? `${inputStats.totalChars}/${inputStats.limits.max_total_chars} chars`
          : `${inputStats.totalChars}/${inputStats.limits.max_total_chars} 字`
        : en
          ? `${inputStats.totalChars} chars`
          : `${inputStats.totalChars} 字`;
    const singlePart =
      inputStats.nearLimit.segmentChars || inputStats.exceeded.segmentChars
        ? en
          ? ` · max seg ${inputStats.maxSegmentChars}/${inputStats.limits.max_segment_chars}`
          : ` · 单段 ${inputStats.maxSegmentChars}/${inputStats.limits.max_segment_chars} 字`
        : "";
    const codePart =
      inputStats.verbatimCount > 0
        ? en
          ? ` · ${inputStats.verbatimCount} code`
          : ` · ${inputStats.verbatimCount} 段代码`
        : "";
    return `${segPart} · ${charPart}${singlePart}${codePart}`;
  };

  const limitErrorText = () => {
    if (!inputStats.exceeded.any) return "";
    const reasons: string[] = [];
    if (inputStats.exceeded.segments) {
      reasons.push(
        en
          ? `too many segments (limit ${inputStats.limits.max_segments})`
          : `超过段数上限（最多 ${inputStats.limits.max_segments} 段）`,
      );
    }
    if (inputStats.exceeded.segmentChars) {
      const idx = inputStats.exceededSegmentIndex + 1;
      reasons.push(
        en
          ? `segment #${idx} exceeds ${inputStats.limits.max_segment_chars} chars`
          : `第 ${idx} 段超过单段字数上限（最多 ${inputStats.limits.max_segment_chars} 字）`,
      );
    }
    if (inputStats.exceeded.totalChars) {
      reasons.push(
        en
          ? `exceeds total limit (${inputStats.limits.max_total_chars} chars)`
          : `超过总字数上限（最多 ${inputStats.limits.max_total_chars} 字）`,
      );
    }
    return reasons.join(en ? "; " : "；");
  };

  const fontSizeMode =
    inputStats.segmentCount === 0 || inputStats.isShortText ? "short" : "normal";

  const stageLabel = () => {
    if (!stageProgress) return "";
    const sec =
      typeof stageProgress.elapsed_ms === "number"
        ? ` ${(stageProgress.elapsed_ms / 1000).toFixed(1)}s`
        : "";
    return en ? `Starting local model…${sec}` : `正在启动本地模型…${sec}`;
  };

  const renderModeSwitcherAndCopy = () => {
    const viewOpts: { value: ResultDisplayMode; label: string }[] = [
      { value: "bilingual", label: en ? "Bilingual" : "段落对照" },
      { value: "translation", label: en ? "Translation" : "只看译文" },
    ];
    return (
      <>
        <SegmentedControl
          value={displayMode}
          onChange={setDisplayMode}
          options={viewOpts}
          ariaLabel={en ? "Display mode" : "展示模式"}
        />
        <div class="mg-studio-head-right">
          {stageProgress ? (
            <span class="hint mg-stage-hint">{stageLabel()}</span>
          ) : null}
          {isStale ? (
            <span class="mg-stale-badge">
              {en ? "Source changed — click Translate" : "原文已改，点翻译更新"}
            </span>
          ) : null}
          {ocrMs ? <span class="hint">OCR {ocrMs}ms</span> : null}
          <CopyButton
            text={fullTranslatedText}
            label={en ? "Copy" : "复制译文"}
            size="sm"
            lang={uiLang}
          />
        </div>
      </>
    );
  };

  const renderParagraphStream = () => {
    if (segments.length === 0) return null;
    return (
      <div
        class="mg-float-body"
        data-mode={displayMode}
        data-size={fontSizeMode}
      >
        {segments.map((seg) => {
          const isRetrying = retryingSet.has(seg.index);
          const isBusy = seg.status === "loading" || isRetrying;
          const isVerbatim =
            seg.source_kind === "verbatim" || seg.channel === "verbatim";
          return (
            <div
              key={seg.index}
              class="mg-para-item"
              data-verbatim={isVerbatim ? "true" : undefined}
            >
              {displayMode === "bilingual" && !isVerbatim ? (
                <p class="mg-para-raw">{seg.raw_source || seg.source}</p>
              ) : null}
              {seg.translation ? (
                <div class="mg-para-trans-row">
                  {isVerbatim ? (
                    <pre class="mg-para-code"><code>{seg.translation}</code></pre>
                  ) : (
                    <p class="mg-para-trans">{seg.translation}</p>
                  )}
                  <span class="mg-para-tag-wrap">
                    <Tag
                      tone={
                        seg.source_kind === "user" ||
                        seg.source_kind?.startsWith("pack:") ||
                        seg.channel === "revision" ||
                        seg.channel === "dictionary"
                          ? "accent"
                          : undefined
                      }
                    >
                      {channelLabel(seg)}
                    </Tag>
                  </span>
                </div>
              ) : isBusy ? (
                <div class="mg-para-loading" aria-live="polite">
                  <span class="mg-para-dot" aria-hidden="true" />
                  <span>{en ? "Translating…" : "翻译中…"}</span>
                </div>
              ) : seg.error ? (
                <div class="mg-para-error-row">
                  <span class="field-error">
                    {resolveError(seg.error, uiLang).message}
                    {seg.retry_after_seconds
                      ? en
                        ? ` (retry in ~${seg.retry_after_seconds}s)`
                        : `（建议 ${seg.retry_after_seconds} 秒后重试）`
                      : ""}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<IconRefresh size={13} />}
                    busy={isRetrying}
                    onClick={() => void retrySegment(seg)}
                  >
                    {en ? "Retry" : "重试这段"}
                  </Button>
                </div>
              ) : (
                <span class="hint">{en ? "Cancelled" : "未完成"}</span>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <section
      class={
        image
          ? "panel mg-section mg-translate-section mg-image-translate"
          : "panel mg-section mg-translate-section"
      }
      onPaste={handlePaste}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const file = e.dataTransfer?.files?.[0];
        if (file && file.type.startsWith("image/")) {
          readFileAsDataUrl(file);
        }
      }}
    >
      {/* Unified Translator Control Bar */}
      <div class="mg-translator-bar">
        <div class="mg-translator-bar-left">
          <div class="mg-lang-pill">
            <span class="mg-source-lang-label">
              {formatDetectedSourceLabel(detectedSourceLang, uiLang)}
            </span>
            <button
              type="button"
              class="mg-swap-btn"
              disabled={!fullTranslatedText}
              aria-label={en ? "Swap languages" : "互换语言"}
              title={en ? "Swap languages" : "互换语言"}
              onClick={handleSwapLanguages}
            >
              <IconSwap size={14} />
            </button>
            <div style={{ width: "136px" }}>
              <Select
                value={targetLang}
                options={sharedRules.targetLanguages.map((item) => ({
                  value: item.code,
                  label: en ? item.enLabel : item.zhLabel,
                }))}
                onValueChange={(value) => {
                  if (value === targetLang) return;
                  cancelTranslation(false);
                  setTargetLang(value);
                }}
              />
            </div>
          </div>

          <SegmentedControl
            value={routing}
            onChange={(value) => {
              if (value === routing) return;
              cancelTranslation(false);
              setRouting(value);
            }}
            options={[
              { value: "local-first", label: en ? "Route order" : "按路由表" },
              { value: "local-only", label: en ? "Local only" : "仅本地" },
              { value: "cloud-only", label: en ? "Cloud only" : "仅云端" },
            ]}
            ariaLabel={en ? "Routing for this translation" : "本次翻译的路由"}
          />

          {data.deployments.length > 1 ? (
            <div style={{ width: "156px" }}>
              <Select
                value={selectedDeployment}
                options={[
                  {
                    value: "",
                    label: en ? `Default (${data.settings.model})` : "默认实例",
                  },
                  ...data.deployments
                    .filter((d) => !d.default)
                    .map((d) => ({
                      value: d.id,
                      label: d.id,
                    })),
                ]}
                onValueChange={(value) => {
                  if (value === selectedDeployment) return;
                  cancelTranslation(false);
                  setSelectedDeployment(value);
                }}
              />
            </div>
          ) : null}

          <SegmentedControl
            value={preserveLines ? "lines" : "smart"}
            onChange={(m) => handleTogglePreserveLines(m === "lines")}
            options={[
              { value: "smart", label: en ? "Smart Merge" : "智能合并段落" },
              { value: "lines", label: en ? "Line-by-line" : "逐行翻译" },
            ]}
          />
        </div>

        <div class="mg-translator-bar-right">
          {isDesktopMode && data.ocr.platform_capture ? (
            <Button
              variant="primary"
              size="sm"
              icon={<IconCamera size={14} />}
              busy={store.isBusy("translate:capture")}
              onClick={handleCaptureScreen}
            >
              {en ? "Screenshot" : "截图翻译"}
            </Button>
          ) : null}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            style={{ display: "none" }}
            onChange={(e) => {
              const f = (e.currentTarget as HTMLInputElement).files?.[0];
              if (f) readFileAsDataUrl(f);
              if (fileInputRef.current) fileInputRef.current.value = "";
            }}
          />
          <Button
            size="sm"
            icon={<IconImage size={14} />}
            onClick={() => fileInputRef.current?.click()}
          >
            {en ? "Image" : "选择图片"}
          </Button>
          {!data.ocr.installed ? (
            <Button
              size="sm"
              icon={<IconDownload size={14} />}
              busy={store.isBusy("translate:ocr-install")}
              onClick={handleInstallOcr}
            >
              {en ? "Install OCR" : "安装 OCR"}
            </Button>
          ) : null}
          {routing !== "local-only" && !hasCloudChannel ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onNavigate("channels")}
            >
              {en ? "Add cloud channel" : "添加云端渠道"}
            </Button>
          ) : null}
        </div>
      </div>

      {/* Single inline banner below toolbar so it never covers toolbar buttons (item 10) */}
      <div class="mg-translate-banner-slot">
        <FeedbackBanner scope="translate" lang={uiLang} inline />
      </div>

      {image ? (
        <div class="mg-image-workbench">
          <div class="mg-image-preview">
            <div class="mg-studio-head">
              <SegmentedControl
                value={imageTranslations.length ? imageView : "original"}
                onChange={(view: ImageView) => setImageView(view)}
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
              <div class="actions mg-image-actions">
                {isDesktopMode && (
                  <Button size="sm" onClick={() => void openImagePreview()}>
                    {previewLabel}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!cropBox}
                  onClick={() => {
                    cancelTranslation(false);
                    setCropBox(null);
                  }}
                >
                  {en ? "Clear crop" : "取消框选"}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  icon={<IconTranslate size={14} />}
                  busy={translating}
                  onClick={() => void executeImageTranslate()}
                >
                  {en ? "OCR & Translate" : "识别并翻译"}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<IconTrash size={14} />}
                  aria-label={en ? "Remove image" : "移除图片"}
                  title={en ? "Remove image" : "移除图片"}
                  onClick={() => {
                    imageLoad.current++;
                    resetImageResult();
                    setImage(null);
                  }}
                />
              </div>
            </div>
            <div class="mg-crop-stage-wrap">
              <div
                class="mg-crop-stage"
                style={{ "--mg-image-ratio": image.aspect }}
                onPointerDown={(event) => {
                  if (event.button !== 0 || !event.isPrimary) return;
                  cancelTranslation(false);
                  const point = cropPoint(event, event.currentTarget);
                  event.currentTarget.setPointerCapture(event.pointerId);
                  cropPointer.current = event.pointerId;
                  setCropBox({
                    x0: point.x,
                    y0: point.y,
                    x1: point.x,
                    y1: point.y,
                  });
                }}
                onPointerMove={(event) => {
                  if (cropPointer.current !== event.pointerId) return;
                  const point = cropPoint(event, event.currentTarget);
                  setCropBox(
                    (previous) =>
                      previous && { ...previous, x1: point.x, y1: point.y },
                  );
                }}
                onPointerUp={(event) => {
                  if (cropPointer.current !== event.pointerId) return;
                  cropPointer.current = undefined;
                  const point = cropPoint(event, event.currentTarget);
                  const rect = event.currentTarget.getBoundingClientRect();
                  setCropBox((previous) => {
                    if (
                      !previous ||
                      Math.abs(point.x - previous.x0) * rect.width < 8 ||
                      Math.abs(point.y - previous.y0) * rect.height < 8
                    ) {
                      return null;
                    }
                    return { ...previous, x1: point.x, y1: point.y };
                  });
                }}
                onLostPointerCapture={(event) => {
                  if (cropPointer.current === event.pointerId) {
                    cropPointer.current = undefined;
                    setCropBox(null);
                  }
                }}
              >
                <img
                  src={image.src}
                  alt={en ? "Image to translate" : "待翻译图片"}
                  draggable={false}
                />
                <ImageOverlayLayer
                  src={image.src}
                  overlays={imageTranslations}
                  active={imageView === "translated"}
                  lang={uiLang}
                />
                {cropBox && (
                  <div
                    class="mg-crop-rect"
                    aria-hidden="true"
                    style={{
                      left: `${Math.min(cropBox.x0, cropBox.x1) * 100}%`,
                      top: `${Math.min(cropBox.y0, cropBox.y1) * 100}%`,
                      width: `${Math.abs(cropBox.x1 - cropBox.x0) * 100}%`,
                      height: `${Math.abs(cropBox.y1 - cropBox.y0) * 100}%`,
                    }}
                  />
                )}
              </div>
            </div>
          </div>

          <section
            class="mg-image-text-panel"
            aria-labelledby="mg-image-translation-title"
          >
            <div class="mg-studio-head">
              <h2 id="mg-image-translation-title">
                {en ? "Translation" : "译文"}
              </h2>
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
              {fullTranslatedText || (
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
              {fullTranslatedText &&
                segments.some((segment) => segment.error) && (
                  <div class="hint">
                    {en
                      ? "Some paragraphs could not be translated."
                      : "部分段落翻译失败。"}
                  </div>
                )}
            </div>
          </section>

          <section
            class="mg-image-text-panel"
            aria-labelledby="mg-image-source-title"
          >
            <div class="mg-studio-head">
              <h2 id="mg-image-source-title">
                {en ? "Recognized text" : "识别原文"}
              </h2>
              <Button
                size="sm"
                disabled={!sourceText.trim()}
                busy={translating}
                onClick={() =>
                  void executeImageTranslate({ useEditedTextOnly: true })
                }
              >
                {en ? "Re-translate" : "按修改后原文重译"}
              </Button>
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
              onValueInput={(value) => {
                cancelTranslation(false);
                setSourceText(value);
                setRawInputBackup(value);
              }}
            />
          </section>
        </div>
      ) : (
        /* Seamless Dual-Pane Text Translator Studio */
        <div class="mg-studio-card">
          <div class="mg-studio-pane mg-studio-source">
            <textarea
              class="mg-studio-textarea"
              data-size={fontSizeMode}
              placeholder={
                en
                  ? "Type or paste text, then click Translate or press Ctrl+Enter"
                  : "输入或粘贴文字，点翻译或按 Ctrl+Enter"
              }
              value={sourceText}
              onCompositionStart={() => {
                composing.current = true;
              }}
              onCompositionEnd={(event) => {
                composing.current = false;
                updateText(event.currentTarget.value);
              }}
              onInput={(event) => {
                updateText(event.currentTarget.value);
              }}
              onKeyDown={(event) => {
                if (
                  !composing.current &&
                  !event.isComposing &&
                  (event.ctrlKey || event.metaKey) &&
                  event.key === "Enter"
                ) {
                  event.preventDefault();
                  void executeTextStream({
                    overrideText: event.currentTarget.value,
                  });
                }
              }}
            />
            {inputStats.exceeded.any ? (
              <div class="mg-limit-error" role="alert">
                {limitErrorText()}
              </div>
            ) : null}
            <div class="mg-studio-foot">
              <div class="mg-studio-foot-meta">
                <span
                  class="mg-char-counter"
                  data-state={
                    inputStats.exceeded.any
                      ? "error"
                      : inputStats.nearLimit.any
                        ? "near"
                        : "ok"
                  }
                >
                  {formatLimitSummary()}
                </span>
                {history.length > 0 ? (
                  <div class="mg-history-wrap" ref={historyWrapRef}>
                    <button
                      type="button"
                      class="mg-history-trigger"
                      aria-expanded={historyOpen}
                      aria-haspopup="menu"
                      onClick={() => setHistoryOpen((open) => !open)}
                    >
                      <IconClock size={13} />
                      <span>{en ? "Recent" : "最近"}</span>
                    </button>
                    {historyOpen ? (
                      <div class="mg-history-popover" role="menu">
                        <div class="mg-history-head">
                          <span>
                            {en ? "Recent (in memory)" : "最近翻译（仅内存）"}
                          </span>
                          <button
                            type="button"
                            class="mg-history-clear"
                            onClick={() => {
                              setHistory([]);
                              setHistoryOpen(false);
                            }}
                          >
                            {en ? "Clear" : "清空"}
                          </button>
                        </div>
                        {history.map((entry) => (
                          <button
                            key={entry.id}
                            type="button"
                            role="menuitem"
                            class="mg-history-item"
                            onClick={() => restoreHistoryEntry(entry)}
                          >
                            <span class="mg-history-src">{entry.source}</span>
                            <span class="mg-history-trans">
                              {entry.translation}
                            </span>
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
              <div class="actions" style={{ margin: 0 }}>
                {sourceText ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => updateText("")}
                  >
                    {en ? "Clear" : "清空"}
                  </Button>
                ) : null}
                {translating ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<IconClose size={14} />}
                    onClick={() => {
                      cancelTranslation(false, true);
                      feedbackStore.setBanner("translate", {
                        tone: "info",
                        message: en
                          ? "Translation cancelled."
                          : "已取消本次翻译。",
                      });
                    }}
                  >
                    {en ? "Cancel" : "取消"}
                  </Button>
                ) : null}
                <Button
                  variant="primary"
                  disabled={!inputStats.canSubmit}
                  busy={translating}
                  onClick={() => void executeTextStream()}
                >
                  {en ? "Translate" : "翻译"}
                </Button>
              </div>
            </div>
          </div>

          <div
            class="mg-studio-pane mg-studio-result"
            data-stale={isStale ? "true" : undefined}
            aria-busy={translating}
          >
            <div class="mg-studio-head">{renderModeSwitcherAndCopy()}</div>
            {segments.length > 0 ? (
              renderParagraphStream()
            ) : (
              <div class="mg-studio-empty">
                <IconTranslate size={24} />
                <span>
                  {translating
                    ? stageProgress
                      ? stageLabel()
                      : en
                        ? "Translating…"
                        : "正在翻译…"
                    : en
                      ? "Translation will appear here"
                      : "译文将在此按段落显示"}
                </span>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
