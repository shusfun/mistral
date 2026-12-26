import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import { createPortal } from "preact/compat";
import {
  Button,
  CopyButton,
  FeedbackBanner,
  IconCamera,
  IconClose,
  IconDownload,
  IconImage,
  IconRefresh,
  IconSliders,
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
  decodeDesktopTranslateStreamEvent,
  isDesktopMode,
  nativeCommand,
  newTrace,
  recordUiTrace,
  shouldFallbackToFetchStream,
  subscribeDesktopTranslateStream,
} from "../api";
import { toUiLang, type ManagerLocale } from "../i18n";
import { OperationProgress } from "../components/OperationProgress";
import {
  formatOperationKind,
  pickOperation,
} from "../operation-labels";
import {
  ImageOverlayLayer,
  exportTranslatedImagePng,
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
  formatOcrSizeLabel,
  formatRemainingSeconds,
  formatStoreCount,
  isNoAvailableSourceError,
  isRateLimitError,
  isRetryableWarningError,
  isTranslationStale,
  normalizeDetectedSourceLang,
  normalizeLimits,
  normalizeSwappableLang,
  parseNdjsonChunk,
  pickPrimaryNoSourceAction,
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
  DeviceInfoResponse,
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

function useFloatingPosition(
  open: boolean,
  anchor: HTMLElement | null,
  popover: HTMLElement | null,
  options: { placement: "top" | "bottom"; align: "start" | "end" },
) {
  const { placement, align } = options;
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  useLayoutEffect(() => {
    if (!open || !anchor) {
      setPos(null);
      return;
    }
    const update = () => {
      const r = anchor.getBoundingClientRect();
      const ph = popover?.offsetHeight || 220;
      const pw = popover?.offsetWidth || 300;
      const gap = 6;
      const margin = 8;
      const below = window.innerHeight - r.bottom - gap - margin;
      const above = r.top - gap - margin;
      const placeAbove =
        placement === "top"
          ? above >= Math.min(ph, 160) || above >= below
          : ph > below && above > below;
      const maxHeight = Math.max(120, Math.min(420, placeAbove ? above : below));
      const usedH = Math.min(ph, maxHeight);
      const top = Math.max(
        margin,
        Math.min(
          placeAbove ? r.top - gap - usedH : r.bottom + gap,
          window.innerHeight - usedH - margin,
        ),
      );
      let left = align === "end" ? r.right - pw : r.left;
      left = Math.max(margin, Math.min(left, window.innerWidth - pw - margin));
      setPos({ top, left, maxHeight });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    if (ro) {
      ro.observe(anchor);
      if (popover) ro.observe(popover);
    }
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      ro?.disconnect();
    };
  }, [open, anchor, popover, placement, align]);
  return pos;
}

export function TranslatePage({
  data,
  deviceInfo,
  locale,
  active = true,
  pendingScreenshot,
  onClearPendingScreenshot,
  onRefresh,
  onNavigate,
}: {
  data: StatusResponse;
  deviceInfo?: DeviceInfoResponse | null;
  locale: ManagerLocale;
  active?: boolean;
  pendingScreenshot: { src: string; trace?: string } | null;
  onClearPendingScreenshot: () => void;
  onRefresh: () => Promise<void>;
  onNavigate: (route: RouteId, subPath?: string) => void;
}) {
  void active;
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";

  const fileInputRef = useRef<HTMLInputElement>(null);
  const historyTriggerRef = useRef<HTMLButtonElement>(null);
  const [historyPopEl, setHistoryPopEl] = useState<HTMLDivElement | null>(null);
  const optionsTriggerRef = useRef<HTMLSpanElement>(null);
  const [optionsPopEl, setOptionsPopEl] = useState<HTMLDivElement | null>(null);
  const imageLoad = useRef(0);
  const activeRequest = useRef<{
    id: string;
    controller: AbortController;
  }>(undefined);
  const retryingIndices = useRef<Set<number>>(new Set());
  const retryControllers = useRef<Map<number, AbortController>>(new Map());
  const composing = useRef(false);
  // Strictly in-memory confirmation per page load (never persisted to storage/URL).
  const cloudImageConfirmedRef = useRef(false);
  const renderTrace = useRef<string | undefined>(undefined);
  const cropPointer = useRef<number | undefined>(undefined);
  const prevOcrInstalledRef = useRef<boolean>(Boolean(data.ocr.installed));
  const prevOcrOpStateRef = useRef<string | undefined>(undefined);
  const stageStartedAtRef = useRef<number | null>(null);

  // Source, translation & recent 5 history strictly stay in component memory only.
  const [sourceText, setSourceText] = useState("");
  const [rawInputBackup, setRawInputBackup] = useState<string | null>(null);
  const [preserveLines, setPreserveLines] = useState(false);
  const [displayMode, setDisplayMode] =
    useState<ResultDisplayMode>("bilingual");

  const [limits, setLimits] = useState<TranslateLimits>(DEFAULT_TRANSLATE_LIMITS);
  const defaultTargetLang = data.settings.default_target_lang || "zh-CN";
  const userChangedTargetLangRef = useRef(false);
  const [targetLang, setTargetLang] = useState(defaultTargetLang);

  useEffect(() => {
    if (!userChangedTargetLangRef.current) {
      setTargetLang(defaultTargetLang);
    }
  }, [defaultTargetLang]);
  const [routing, setRouting] = useState<
    "" | "local-only" | "cloud-only"
  >("");
  const [selectedDeployment, setSelectedDeployment] = useState("");

  const [segments, setSegments] = useState<StreamSegmentItem[]>([]);
  const [translatedSnapshot, setTranslatedSnapshot] =
    useState<TranslatedSnapshot | null>(null);
  const [detectedSourceLang, setDetectedSourceLang] = useState<string | undefined>(
    undefined,
  );
  const [stageProgress, setStageProgress] = useState<StageProgress | null>(null);
  const [stageElapsedMs, setStageElapsedMs] = useState<number>(0);
  const [ocrMs, setOcrMs] = useState<number | undefined>(undefined);
  const [translating, setTranslating] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [retryingSet, setRetryingSet] = useState<Set<number>>(() => new Set());
  const [retryDeadlines, setRetryDeadlines] = useState<Record<number, number>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [history, setHistory] = useState<TranslationHistoryEntry[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [exportingImage, setExportingImage] = useState(false);
  const [ocrInstallError, setOcrInstallError] = useState<string | null>(null);
  const [noSourceError, setNoSourceError] = useState<string | null>(null);
  const [pendingCloudConfirm, setPendingCloudConfirm] = useState<{
    opts?: ImageTranslateOptions;
    textCandidate: string;
    previousResult: DesktopTranslateResponse;
  } | null>(null);

  const [image, setImage] = useState<{
    src: string;
    aspect: number;
    naturalWidth: number;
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
  const ocrOp = useMemo(
    () => pickOperation(data.operations, { kind: "ocr_install" }),
    [data.operations],
  );
  const ocrInstalling = ocrOp?.state === "running";
  const showOcrPanel =
    !data.ocr.installed ||
    ocrInstalling ||
    Boolean(ocrInstallError) ||
    (ocrOp?.state === "failed" ||
      ocrOp?.state === "interrupted" ||
      ocrOp?.state === "cancelled");
  // 面板出现时降为次按钮，避免与面板里的主按钮抢视线；只有未安装或正在安装时才禁用。
  const ocrReady = !showOcrPanel;
  const ocrUsable = data.ocr.installed && !ocrInstalling;

  const historyPos = useFloatingPosition(
    historyOpen,
    historyTriggerRef.current,
    historyPopEl,
    { placement: "top", align: "start" },
  );
  const optionsPos = useFloatingPosition(
    optionsOpen,
    optionsTriggerRef.current,
    optionsPopEl,
    { placement: "bottom", align: "end" },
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
      const target = ev.target as Node;
      if (
        !historyTriggerRef.current?.contains(target) &&
        !historyPopEl?.contains(target)
      ) {
        setHistoryOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.stopPropagation();
        setHistoryOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [historyOpen, historyPopEl]);

  useEffect(() => {
    if (!optionsOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (
        !optionsTriggerRef.current?.contains(target) &&
        !optionsPopEl?.contains(target)
      ) {
        setOptionsOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.stopPropagation();
        setOptionsOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [optionsOpen, optionsPopEl]);

  // 本地驱动启动模型阶段已用秒数（避免有云端渠道后端不发心跳时秒数冻结）。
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

  // 仅在存在未到期的限流倒计时时启动定时器，归零即停（空闲零写入/零定时器）。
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
        const keys = Object.keys(prev);
        const remaining: Record<number, number> = {};
        let changed = false;
        for (const k of keys) {
          const idx = Number(k);
          if (prev[idx] > now) {
            remaining[idx] = prev[idx];
          } else {
            changed = true;
          }
        }
        return changed ? remaining : prev;
      });
    }, 250);
    return () => clearInterval(timer);
  }, [hasActiveCooldown]);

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
    setRetryDeadlines({});
    setNoSourceError(null);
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
        naturalWidth: decoded.naturalWidth,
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

  const handleInstallOcr = () => {
    if (ocrInstalling || store.isBusy("translate:ocr-install")) return;
    return runTracked(
      { key: "translate:ocr-install", scope: "translate", lang: uiLang },
      async () => {
        const sizeLabel = formatOcrSizeLabel(data.ocr.download_bytes, uiLang, formatBytes, {
          estimated: data.ocr.download_bytes_estimated ?? true,
        });
        const ok = await confirmAction({
          message: en
            ? `Download and install local RapidOCR (${sizeLabel})?`
            : `确认下载并安装本地离线 OCR 引擎（RapidOCR PP-OCRv4，${sizeLabel}）？`,
          lang: uiLang,
        });
        if (!ok) return;
        setOcrInstallError(null);
        try {
          await api("/api/v1/ocr/install", { source: "translate" });
          await onRefresh();
        } catch (err) {
          if (
            err instanceof ApiError &&
            err.message === "installation_in_progress" &&
            err.conflictKind
          ) {
            const kindLabel = formatOperationKind(err.conflictKind, uiLang);
            setOcrInstallError(
              en
                ? `${kindLabel} is already in progress. Try again when it finishes.`
                : `正在${kindLabel}，完成后再试。`,
            );
          } else {
            setOcrInstallError(resolveError(err, uiLang).message);
          }
        }
      },
    );
  };

  const handleCancelOcr = () => {
    if (!ocrOp || ocrOp.state !== "running") return;
    return runTracked(
      { key: "translate:ocr-cancel", scope: "translate", lang: uiLang },
      async () => {
        try {
          await api("/api/v1/tasks/cancel", { id: ocrOp.id });
          await onRefresh();
        } catch (err) {
          setOcrInstallError(resolveError(err, uiLang).message);
        }
      },
    );
  };

  const showOcrMissingBanner = () => {
    setOcrInstallError(null);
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

  const readDesktopStreamResponse = async (
    body: Record<string, unknown>,
    trace: string,
    signal: AbortSignal,
    onEvent: (event: StreamEvent) => void,
  ): Promise<boolean> => {
    const streamId =
      typeof body.stream_id === "string" && body.stream_id
        ? body.stream_id
        : createStreamId();
    let settled = false;
    let resolveDone!: () => void;
    let rejectDone!: (err: unknown) => void;
    const donePromise = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const finishResolve = () => {
      if (settled) return;
      settled = true;
      resolveDone();
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      rejectDone(err);
    };

    const unsubscribe = subscribeDesktopTranslateStream((rawEv) => {
      const decoded = decodeDesktopTranslateStreamEvent(rawEv);
      if (!decoded || decoded.stream_id !== streamId) return;
      const rawEvent = decoded.event;
      if (rawEvent.type === "error") {
        const code =
          (typeof rawEvent.error === "string" && rawEvent.error) ||
          (typeof rawEvent.code === "string" && rawEvent.code) ||
          "translation_failed";
        const status = typeof rawEvent.status === "number" ? rawEvent.status : 0;
        if (status === 401 || code === "invalid_token") {
          void onRefresh().catch(() => {});
        }
        finishReject(
          new ApiError(code, status, typeof rawEvent.detail === "string" ? rawEvent.detail : undefined),
        );
        return;
      }
      onEvent(rawEvent as unknown as StreamEvent);
      if (rawEvent.type === "done") {
        finishResolve();
      }
    });

    const onAbort = () => {
      void nativeCommand("translate-stream-cancel", streamId, trace).catch(() => {});
      finishReject(new ApiError("cancelled", 0));
    };
    if (signal.aborted) {
      unsubscribe();
      throw new ApiError("cancelled", 0);
    }
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      await nativeCommand(
        "translate-stream-start",
        JSON.stringify({ stream_id: streamId, body }),
        trace,
      );
      await donePromise;
      return true;
    } catch (err) {
      if (shouldFallbackToFetchStream(err)) {
        return false;
      }
      throw err;
    } finally {
      signal.removeEventListener("abort", onAbort);
      unsubscribe();
    }
  };

  const readStreamResponse = async (
    body: Record<string, unknown>,
    trace: string,
    signal: AbortSignal,
    onEvent: (event: StreamEvent) => void,
  ) => {
    if (isDesktopMode) {
      const handled = await readDesktopStreamResponse(body, trace, signal, onEvent);
      if (handled) return;
    }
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
      setNoSourceError(null);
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
      setRetryDeadlines({});
      if (res.cloud_confirmation_required) {
        setPendingCloudConfirm({
          opts,
          textCandidate,
          previousResult: res,
        });
      } else if (
        firstFailure &&
        !mergedSegments.some((segment) => segment.translation)
      ) {
        setPendingCloudConfirm(null);
        // 全部失败由译文区与顶部派生状态条就地显示，不依赖一次性 banner。
        feedbackStore.clearBanner("translate");
      } else if (res.fallback_reason) {
        setPendingCloudConfirm(null);
        const fb = resolveError(res.fallback_reason, uiLang);
        feedbackStore.setBanner("translate", {
          tone: "info",
          message: en
            ? `Local model unavailable (${fb.message}); translated via cloud fallback.`
            : `本地模型暂不可用（${fb.message}），已回退云端完成翻译。`,
        });
      } else {
        setPendingCloudConfirm(null);
        feedbackStore.clearBanner("translate");
      }
      void onRefresh().catch(() => {});
    } catch (error) {
      if (!obsolete()) {
        if (error instanceof ApiError && error.message === "ocr_not_installed") {
          showOcrMissingBanner();
        } else if (error instanceof ApiError && isNoAvailableSourceError(error.message)) {
          feedbackStore.clearBanner("translate");
          setNoSourceError(error.message);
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
    const controller = new AbortController();
    const request = { id: streamId, controller };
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
        if (error instanceof ApiError && error.message === "cancelled") {
          // ignored
        } else if (error instanceof ApiError && isNoAvailableSourceError(error.message)) {
          feedbackStore.clearBanner("translate");
          setNoSourceError(error.message);
        } else {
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
    if (isStale) return;
    const deadline = retryDeadlines[seg.index];
    if (formatRemainingSeconds(deadline, Date.now()) > 0) return;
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
            if (
              ev.error &&
              typeof ev.retry_after_seconds === "number" &&
              Number.isFinite(ev.retry_after_seconds) &&
              ev.retry_after_seconds > 0
            ) {
              const nextDeadline = Date.now() + Math.ceil(ev.retry_after_seconds) * 1000;
              setRetryDeadlines((prev) => ({ ...prev, [ev.index]: nextDeadline }));
            } else if (!ev.error) {
              setRetryDeadlines((prev) => {
                if (!(ev.index in prev)) return prev;
                const next = { ...prev };
                delete next[ev.index];
                return next;
              });
            }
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

  // OCR 安装完成后自动刷新状态，并在有待识别图片时自动接续识别并翻译。
  useEffect(() => {
    const prevInstalled = prevOcrInstalledRef.current;
    const nextInstalled = Boolean(data.ocr.installed);
    prevOcrInstalledRef.current = nextInstalled;

    const prevOpState = prevOcrOpStateRef.current;
    prevOcrOpStateRef.current = ocrOp?.state;

    if (prevOpState === "running" && ocrOp?.state === "success" && !nextInstalled) {
      void onRefresh().catch(() => {});
    }
    if (nextInstalled) {
      setOcrInstallError(null);
    }
    if (!prevInstalled && nextInstalled && image && segments.length === 0 && !translating) {
      void executeImageTranslate({ decoded: image.decoded });
    }
  }, [data.ocr.installed, ocrOp?.state, image, segments.length, translating]);

  // 当云端渠道被移除/停用导致当前选中的 cloud-only 不可用时，回退按路由表（""）。
  useEffect(() => {
    if (!hasCloudChannel && routing === "cloud-only") {
      setRouting("");
    }
  }, [hasCloudChannel, routing]);

  const handleConfirmCloudImage = () => {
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

  const handleRetryAllFailed = () => {
    if (image && segments.length > 0) {
      void executeImageTranslate({ decoded: image.decoded });
      return;
    }
    void executeTextStream();
  };

  const updateText = (value: string) => {
    setSourceText(value);
    setRawInputBackup(value);
    if (!value.trim()) {
      cancelTranslation(true);
      setSegments([]);
      setTranslatedSnapshot(null);
      setDetectedSourceLang(undefined);
      setOcrMs(undefined);
      setNoSourceError(null);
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
    setNoSourceError(null);
    const nextSource = fullTranslatedText;
    const mappedDetected = normalizeSwappableLang(detectedSourceLang);
    const nextTarget =
      mappedDetected ||
      (targetLang.toLowerCase().startsWith("zh") ? "en" : "zh-CN");
    setSourceText(nextSource);
    setRawInputBackup(nextSource);
    userChangedTargetLangRef.current = true;
    setTargetLang(nextTarget);
    setDetectedSourceLang(undefined);
    // Keep old right-hand result visible and dimmed (stale) until user clicks Translate.
  };

  const restoreHistoryEntry = (entry: TranslationHistoryEntry) => {
    cancelTranslation(true);
    setNoSourceError(null);
    setHistoryOpen(false);
    setSourceText(entry.source);
    setRawInputBackup(entry.source);
    userChangedTargetLangRef.current = true;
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
      const formatCount = (value: number | null | undefined, zhUnit: string) => {
        const label = formatStoreCount(value, uiLang);
        if (label === "未知" || label === "Unknown") return label;
        return en ? label : `${label} ${zhUnit}`;
      };
      return en
        ? `Store: dict ${formatCount(data.translation_store?.pack_entries, "条")} · rev ${formatCount(data.translation_store?.revisions, "条")} · cache ${formatCount(data.translation_store?.model_entries, "条")}`
        : `词库 ${formatCount(data.translation_store?.pack_entries, "条")} · 修订 ${formatCount(data.translation_store?.revisions, "条")} · 缓存 ${formatCount(data.translation_store?.model_entries, "条")}`;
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
    const sec = ` ${(stageElapsedMs / 1000).toFixed(1)}s`;
    return en ? `Starting local model…${sec}` : `正在启动本地模型…${sec}`;
  };

  const failedSegments = segments.filter((seg) => Boolean(seg.error));
  const failedSegmentCount = failedSegments.length;
  const hasAnyTranslation = segments.some(
    (seg) =>
      Boolean(seg.translation) &&
      seg.source_kind !== "verbatim" &&
      seg.channel !== "verbatim",
  );
  const allSegmentsFailed =
    !translating &&
    !pendingCloudConfirm &&
    segments.length > 0 &&
    failedSegmentCount > 0 &&
    !hasAnyTranslation &&
    !segments.some((seg) => seg.status === "loading" || seg.status === "pending");
  const firstFailedError = failedSegments[0]?.error;
  const isNoSourceAllFailed =
    allSegmentsFailed && isNoAvailableSourceError(firstFailedError);
  const noSourceDisplayError =
    noSourceError || (isNoSourceAllFailed ? firstFailedError || null : null);
  const primaryNoSourceAction = pickPrimaryNoSourceAction(
    deviceInfo,
    data.selected_backend,
  );

  const renderNoSourcePrompt = (code: string) => {
    const message =
      !hasCloudChannel && code === "install_engine_and_model_first"
        ? en
          ? "No translation source is available yet: local model is not installed, and no cloud channel is configured."
          : "还没有可用的翻译来源：本地模型尚未安装，也没有配置云端渠道。"
        : resolveError(code, uiLang).message;
    return (
      <div class="mg-no-source-prompt" role="alert">
        <p class="mg-no-source-text">{message}</p>
        <div class="mg-no-source-actions">
          <Button
            size="sm"
            variant={primaryNoSourceAction === "models" ? "primary" : "secondary"}
            onClick={() => onNavigate("local-models", "models")}
          >
            {en ? "Download local model" : "去下载本地模型"}
          </Button>
          <Button
            size="sm"
            variant={primaryNoSourceAction === "channels" ? "primary" : "secondary"}
            onClick={() => onNavigate("channels", "new")}
          >
            {en ? "Add cloud channel" : "添加云端渠道"}
          </Button>
        </div>
      </div>
    );
  };

  const routingLabel =
    routing === "local-only"
      ? en
        ? "Local only"
        : "仅本地"
      : routing === "cloud-only"
        ? en
          ? "Cloud only"
          : "仅云端"
        : en
          ? "Route order"
          : "按路由表";
  const optionsSummary = preserveLines
    ? `${routingLabel} · ${en ? "Lines" : "逐行"}`
    : `${routingLabel} · ${en ? "Smart" : "合并"}`;

  const handleExportImage = async () => {
    if (!image || imageTranslations.length === 0 || exportingImage) return;
    setExportingImage(true);
    try {
      await exportTranslatedImagePng(image.src, imageTranslations);
    } catch (err) {
      feedbackStore.setBanner("translate", {
        tone: "error",
        message:
          err instanceof Error && err.message === "image_export_failed"
            ? en
              ? "Could not export the translated image."
              : "无法导出译图 PNG。"
            : resolveError(err, uiLang).message,
      });
    } finally {
      setExportingImage(false);
    }
  };

  const renderSegmentErrorRow = (seg: StreamSegmentItem) => {
    if (seg.error === "cloud_image_confirmation_required") {
      return (
        <div class="mg-para-error-row" data-tone="warning">
          <span class="mg-para-error-text is-warning">
            {en
              ? "Waiting for confirmation to send recognized text to cloud."
              : "等待确认允许将识别文字发送至云端。"}
          </span>
        </div>
      );
    }
    const isRetrying = retryingSet.has(seg.index);
    const remainingSec = formatRemainingSeconds(retryDeadlines[seg.index], nowMs);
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
          : `重试 (${remainingSec}s)`
        : en
          ? "Retry"
          : "重试这段";
    return (
      <div class="mg-para-error-row" data-tone={retryable ? "warning" : "error"}>
        <span class={retryable ? "mg-para-error-text is-warning" : "mg-para-error-text is-error"}>
          {errorText}
        </span>
        <Button
          size="sm"
          variant="ghost"
          icon={<IconRefresh size={13} />}
          busy={isRetrying}
          disabled={retryDisabled}
          title={retryTitle}
          onClick={() => void retrySegment(seg)}
        >
          {retryText}
        </Button>
      </div>
    );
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
          {ocrMs ? <span class="hint">OCR {ocrMs}ms</span> : null}
          <CopyButton
            text={fullTranslatedText}
            label={
              isStale
                ? en
                  ? "Copy old"
                  : "复制旧译文"
                : en
                  ? "Copy"
                  : "复制译文"
            }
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
                renderSegmentErrorRow(seg)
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
      {/* Unified Translator Control Bar (single line even at 861px width) */}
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
            <div style={{ width: "128px" }}>
              <Select
                value={targetLang}
                options={sharedRules.targetLanguages.map((item) => ({
                  value: item.code,
                  label: en ? item.enLabel : item.zhLabel,
                }))}
                onValueChange={(value) => {
                  if (value === targetLang) return;
                  cancelTranslation(false);
                  userChangedTargetLangRef.current = true;
                  setTargetLang(value);
                }}
              />
            </div>
          </div>
        </div>

        <div class="mg-translator-bar-right">
          <span ref={optionsTriggerRef} class="mg-options-trigger-wrap">
            <Button
              size="sm"
              variant="ghost"
              icon={<IconSliders size={14} />}
              aria-expanded={optionsOpen ? "true" : "false"}
              aria-haspopup="dialog"
              title={en ? "Translation options" : "翻译选项"}
              onClick={() => setOptionsOpen((open) => !open)}
            >
              {optionsSummary}
            </Button>
          </span>
          {isDesktopMode && data.ocr.platform_capture ? (
            <Button
              variant="secondary"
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
        </div>
      </div>

      {optionsOpen
        ? createPortal(
            <div
              ref={setOptionsPopEl}
              class="ui-popover mg-options-popover"
              data-open=""
              role="dialog"
              aria-label={en ? "Translation options" : "翻译选项"}
              style={
                optionsPos
                  ? {
                      top: `${optionsPos.top}px`,
                      left: `${optionsPos.left}px`,
                      maxHeight: `${optionsPos.maxHeight}px`,
                    }
                  : { visibility: "hidden" }
              }
            >
              <div class="mg-options-group">
                <div class="mg-options-label">
                  {en ? "Routing" : "路由策略"}
                </div>
                <SegmentedControl
                  value={routing}
                  onChange={(value) => {
                    if (value === routing) return;
                    cancelTranslation(false);
                    setRouting(value);
                  }}
                  options={[
                    { value: "", label: en ? "Route order" : "按路由表" },
                    { value: "local-only", label: en ? "Local only" : "仅本地" },
                    {
                      value: "cloud-only",
                      label: en ? "Cloud only" : "仅云端",
                      disabled: !hasCloudChannel,
                    },
                  ]}
                  ariaLabel={en ? "Routing for this translation" : "本次翻译的路由"}
                />
                {!hasCloudChannel ? (
                  <p class="mg-options-hint">
                    {en
                      ? "Cloud only is disabled because no cloud channel is configured."
                      : "未配置可用云端渠道，「仅云端」暂不可用。"}
                  </p>
                ) : null}
              </div>

              {data.deployments.length > 1 ? (
                <div class="mg-options-group">
                  <div class="mg-options-label">
                    {en ? "Local instance" : "本地实例"}
                  </div>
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

              <div class="mg-options-group">
                <div class="mg-options-label">
                  {en ? "Paragraphs" : "段落处理"}
                </div>
                <SegmentedControl
                  value={preserveLines ? "lines" : "smart"}
                  onChange={(m) => handleTogglePreserveLines(m === "lines")}
                  options={[
                    { value: "smart", label: en ? "Smart Merge" : "智能合并段落" },
                    { value: "lines", label: en ? "Line-by-line" : "逐行翻译" },
                  ]}
                />
              </div>
            </div>,
            document.body,
          )
        : null}

      {/* State-derived persistent inline notices (survive route switches) */}
      <div class="mg-translate-banner-slot">
        {showOcrPanel ? (
          ocrOp &&
          (ocrOp.state === "running" ||
            ocrOp.state === "failed" ||
            ocrOp.state === "interrupted" ||
            ocrOp.state === "cancelled") ? (
            <OperationProgress
              op={ocrOp}
              kindLabel={formatOperationKind("ocr_install", uiLang)}
              compact
              lang={uiLang}
              busyCancel={store.isBusy("translate:ocr-cancel")}
              busyRetry={store.isBusy("translate:ocr-install")}
              onCancel={ocrOp.state === "running" ? () => void handleCancelOcr() : undefined}
              onRetry={
                ocrOp.state !== "running" ? () => void handleInstallOcr() : undefined
              }
            />
          ) : (
            <div
              class={`mg-inline-state ${ocrInstallError ? "is-error" : "is-warning"}`}
              role={ocrInstallError ? "alert" : "status"}
            >
              <span>
                {ocrInstallError
                  ? ocrInstallError
                  : en
                    ? "Local OCR runtime is not installed. Install it to recognize and translate images or screenshots."
                    : "尚未安装本地 OCR 引擎，安装后才能识别并翻译图片或截图。"}
              </span>
              <Button
                size="sm"
                variant="primary"
                icon={<IconDownload size={14} />}
                busy={store.isBusy("translate:ocr-install")}
                disabled={ocrInstalling}
                onClick={() => void handleInstallOcr()}
              >
                {ocrInstallError
                  ? en
                    ? "Retry install"
                    : "重试安装"
                  : en
                    ? "Install OCR"
                    : "安装 OCR"}
              </Button>
            </div>
          )
        ) : null}

        {pendingCloudConfirm ? (
          <div class="mg-inline-state is-warning" role="status">
            <span>
              {en
                ? "Allow recognized text to be sent to your configured cloud service? (Asked once per launch.)"
                : "允许将需要云端翻译的识别文字发给已配置的云端服务吗？（本次运行仅询问一次）"}
            </span>
            <Button size="sm" onClick={handleConfirmCloudImage}>
              {en ? "Allow cloud translation" : "允许云端翻译"}
            </Button>
          </div>
        ) : null}

        {!hasCloudChannel && routing !== "local-only" && !showOcrPanel && !noSourceDisplayError ? (
          <div class="mg-inline-state is-info" role="status">
            <span>
              {en
                ? "No cloud channel configured. Translations use the local model only."
                : "尚未配置云端渠道，当前仅使用本地模型翻译。"}
            </span>
            <Button size="sm" variant="ghost" onClick={() => onNavigate("channels", "new")}>
              {en ? "Add cloud channel" : "添加云端渠道"}
            </Button>
          </div>
        ) : null}

        {allSegmentsFailed && !isNoSourceAllFailed ? (
          <div class="mg-inline-state is-error" role="alert">
            <span>
              {firstFailedError
                ? resolveError(firstFailedError, uiLang).message
                : en
                  ? "All paragraphs failed to translate."
                  : "全部段落翻译失败，请重试。"}
            </span>
            <Button
              size="sm"
              icon={<IconRefresh size={13} />}
              onClick={handleRetryAllFailed}
            >
              {en ? "Retry all" : "重试全部"}
            </Button>
          </div>
        ) : null}

        <FeedbackBanner scope="translate" lang={uiLang} inline />
      </div>

      {image ? (
        <div class="mg-image-workbench">
          <div class="mg-image-preview">
            <div class="mg-studio-head">
              <div class="mg-image-head-left">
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
                {failedSegmentCount > 0 ? (
                  <span class="mg-image-untranslated-tag">
                    {en
                      ? `${failedSegmentCount} untranslated`
                      : `还有 ${failedSegmentCount} 段未译出`}
                  </span>
                ) : null}
              </div>
              <div class="actions mg-image-actions">
                <Button
                  size="sm"
                  icon={<IconDownload size={14} />}
                  disabled={!imageTranslations.length}
                  busy={exportingImage}
                  onClick={() => void handleExportImage()}
                >
                  {en ? "Save PNG" : "保存译图"}
                </Button>
                {isDesktopMode && (
                  <Button size="sm" onClick={() => void openImagePreview()}>
                    {previewLabel}
                  </Button>
                )}
                {cropBox ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      cancelTranslation(false);
                      setCropBox(null);
                    }}
                  >
                    {en ? "Clear crop" : "取消框选"}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant={ocrReady && !noSourceDisplayError ? "primary" : "secondary"}
                  disabled={!ocrUsable}
                  title={
                    ocrUsable
                      ? undefined
                      : en
                        ? "Install the local OCR engine first"
                        : "先安装本地 OCR 引擎"
                  }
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
                  naturalWidth={image.naturalWidth}
                  lang={uiLang}
                  onError={(message) =>
                    feedbackStore.setBanner("translate", {
                      tone: "error",
                      message,
                    })
                  }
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
            <div class="mg-image-gesture-hint">
              {en
                ? "Drag to select region · Click text to copy · Hold Alt to peek original"
                : "拖拽框选区域 · 点击译文复制 · 按住 Alt 看原图"}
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
              {noSourceDisplayError ? (
                renderNoSourcePrompt(noSourceDisplayError)
              ) : segments.length > 0 ? (
                <div class="mg-image-para-list">
                  {segments.map((seg) => {
                    const isRetrying = retryingSet.has(seg.index);
                    const isBusy = seg.status === "loading" || isRetrying;
                    if (seg.translation) {
                      return (
                        <div key={seg.index} class="mg-image-para-item">
                          <p class="mg-image-para-trans">{seg.translation}</p>
                        </div>
                      );
                    }
                    if (isBusy) {
                      return (
                        <div key={seg.index} class="mg-image-para-item">
                          <span class="hint">{en ? "Translating…" : "翻译中…"}</span>
                        </div>
                      );
                    }
                    if (seg.error) {
                      return (
                        <div key={seg.index} class="mg-image-para-item">
                          {renderSegmentErrorRow(seg)}
                        </div>
                      );
                    }
                    return null;
                  })}
                </div>
              ) : (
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
              <div class="mg-studio-head-right">
                <CopyButton
                  text={sourceText}
                  label={en ? "Copy" : "复制原文"}
                  size="sm"
                  lang={uiLang}
                />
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
                  <div class="mg-history-wrap">
                    <button
                      ref={historyTriggerRef}
                      type="button"
                      class="mg-history-trigger"
                      aria-expanded={historyOpen}
                      aria-haspopup="menu"
                      onClick={() => setHistoryOpen((open) => !open)}
                    >
                      <IconClock size={13} />
                      <span>{en ? "Recent" : "最近"}</span>
                    </button>
                    {historyOpen
                      ? createPortal(
                          <div
                            ref={setHistoryPopEl}
                            class="ui-popover mg-history-popover"
                            data-open=""
                            role="menu"
                            style={
                              historyPos
                                ? {
                                    top: `${historyPos.top}px`,
                                    left: `${historyPos.left}px`,
                                    maxHeight: `${historyPos.maxHeight}px`,
                                  }
                                : { visibility: "hidden" }
                            }
                          >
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
                            <div class="mg-history-list">
                              {history.map((entry) => (
                                <button
                                  key={entry.id}
                                  type="button"
                                  role="menuitem"
                                  class="mg-history-item"
                                  onClick={() => restoreHistoryEntry(entry)}
                                >
                                  <span class="mg-history-src" title={entry.source}>
                                    {entry.source}
                                  </span>
                                  <span class="mg-history-trans" title={entry.translation}>
                                    {entry.translation}
                                  </span>
                                </button>
                              ))}
                            </div>
                          </div>,
                          document.body,
                        )
                      : null}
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
                  variant={noSourceDisplayError ? "secondary" : "primary"}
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
            <div class="mg-result-status-slot" aria-live="polite">
              {stageProgress ? (
                <span class="hint mg-stage-hint">{stageLabel()}</span>
              ) : isStale ? (
                <span class="mg-stale-badge">
                  {en ? "Source changed — click Translate" : "原文已改，点翻译更新"}
                </span>
              ) : null}
            </div>
            {noSourceDisplayError ? (
              renderNoSourcePrompt(noSourceDisplayError)
            ) : segments.length > 0 ? (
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
