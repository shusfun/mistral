import "./translate/translate.css";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  SegmentedControl,
  feedbackStore,
  useFeedbackStore,
} from "@shared/design-system";
import { rebuildParagraphs } from "@shared/paragraph-rebuild";
import { api } from "../api";
import { toUiLang, type ManagerLocale } from "../i18n";
import { LOCAL_ROUTE_ID } from "../llm-types";
import { pickOperation } from "../operation-labels";
import { resolveRouteDegradation } from "../route-degradation";
import {
  DEFAULT_TRANSLATE_LIMITS,
  evaluateTranslateInput,
  isNoAvailableSourceError,
  normalizeLimits,
  normalizeSwappableLang,
  type TranslateLimits,
  type TranslationHistoryEntry,
} from "../translate-input";
import type { StreamSegmentItem } from "../translate-stream";
import type { DeviceInfoResponse, RouteId, StatusResponse } from "../types";
import { PageHeader } from "../ui/primitives";
import {
  buildImageOverlays,
  type ResultDisplayMode,
  type TranslateMode,
  type TranslateRouting,
} from "./translate/helpers";
import { ImageTranslatePane } from "./translate/ImageTranslatePane";
import { TextTranslatePane } from "./translate/TextTranslatePane";
import { TranslateFaultBanners } from "./translate/TranslateFaultBanners";
import { TranslateToolbar } from "./translate/TranslateToolbar";
import { useTranslateImage } from "./translate/useTranslateImage";
import { useTranslateStream } from "./translate/useTranslateStream";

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
  void deviceInfo;
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";

  const fileInputRef = useRef<HTMLInputElement>(null);
  const userChangedTargetLangRef = useRef(false);

  const [mode, setMode] = useState<TranslateMode>("text");
  const [sourceLang, setSourceLang] = useState("auto");
  const [sourceText, setSourceText] = useState("");
  const [rawInputBackup, setRawInputBackup] = useState<string | null>(null);
  const [preserveLines, setPreserveLines] = useState(false);
  const [displayMode, setDisplayMode] = useState<ResultDisplayMode>("bilingual");
  const [limits, setLimits] = useState<TranslateLimits>(DEFAULT_TRANSLATE_LIMITS);

  const defaultTargetLang = data.settings.default_target_lang || "zh-CN";
  const [targetLang, setTargetLang] = useState(defaultTargetLang);
  const [routing, setRouting] = useState<TranslateRouting>("");
  const [selectedDeployment, setSelectedDeployment] = useState("");

  useEffect(() => {
    if (!userChangedTargetLangRef.current) setTargetLang(defaultTargetLang);
  }, [defaultTargetLang]);

  useEffect(() => {
    let cancelled = false;
    api<{ limits?: Partial<TranslateLimits> }>("/api/v1/capabilities")
      .then((res) => {
        if (!cancelled && res?.limits) setLimits(normalizeLimits(res.limits));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const hasCloudChannel = (data.channels || []).some(
    (c) => c.enabled && (c.has_key || c.kind === "llm"),
  );
  const ocrOp = useMemo(
    () => pickOperation(data.operations, { kind: "ocr_install" }),
    [data.operations],
  );

  useEffect(() => {
    if (!hasCloudChannel && routing === "cloud-only") setRouting("");
  }, [hasCloudChannel, routing]);

  const streamRef = useRef<ReturnType<typeof useTranslateStream> | null>(null);

  const imgState = useTranslateImage({
    uiLang,
    en,
    sourceLang,
    targetLang,
    getDetectedSourceLang: () => streamRef.current?.detectedSourceLang,
    ocr: data.ocr,
    ocrOp,
    isOcrInstallBusy: store.isBusy("translate:ocr-install"),
    pendingScreenshot,
    onClearPendingScreenshot,
    onRefresh,
    onCancelTranslation: () => streamRef.current?.cancelTranslation(true),
    onResetResults: () => {
      streamRef.current?.resetResults();
      setSourceText("");
      setRawInputBackup(null);
    },
    onEnterImageMode: () => setMode("image"),
    onAutoTranslateImage: (decoded) => {
      void streamRef.current?.executeImageTranslate({ decoded });
    },
  });

  const stream = useTranslateStream({
    uiLang,
    en,
    sourceLang,
    sourceText,
    targetLang,
    routing,
    selectedDeployment,
    preserveLines,
    limits,
    ocrInstalled: Boolean(data.ocr.installed),
    image: imgState.image,
    cropBox: imgState.cropBox,
    onRefresh,
    onSourceTextUpdate: (nextText, rawBackup) => {
      setSourceText(nextText);
      setRawInputBackup(rawBackup);
    },
    onOcrMissing: () => {
      imgState.setOcrInstallError(null);
      setMode("image");
    },
    onImageViewChange: imgState.setImageView,
    onCropTranslated: imgState.setLastTranslatedCrop,
  });

  streamRef.current = stream;

  const inputStats = useMemo(
    () => evaluateTranslateInput(sourceText, { preserveLines, limits }),
    [sourceText, preserveLines, limits],
  );

  const fullTranslatedText = useMemo(
    () =>
      stream.segments
        .map((segment) => segment.translation)
        .filter((t): t is string => Boolean(t))
        .join("\n\n"),
    [stream.segments],
  );

  const imageTranslations = useMemo(
    () => buildImageOverlays(stream.segments, imgState.lastTranslatedCrop),
    [stream.segments, imgState.lastTranslatedCrop],
  );
  imgState.syncImageTranslations(imageTranslations);

  const prevOcrInstalledForAutoRef = useRef<boolean>(Boolean(data.ocr.installed));
  useEffect(() => {
    const prev = prevOcrInstalledForAutoRef.current;
    const next = Boolean(data.ocr.installed);
    prevOcrInstalledForAutoRef.current = next;
    if (!prev && next && imgState.image && stream.segments.length === 0 && !stream.translating) {
      void stream.executeImageTranslate({ decoded: imgState.image.decoded });
    }
  }, [data.ocr.installed, imgState.image, stream.segments.length, stream.translating]);

  const handlePaste = (e: ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) {
          e.preventDefault();
          imgState.readFileAsDataUrl(f);
          return;
        }
      }
    }
  };

  const updateText = (value: string) => {
    setSourceText(value);
    setRawInputBackup(value);
    if (!value.trim()) {
      stream.cancelTranslation(true);
      stream.resetResults();
    }
  };

  const handleTogglePreserveLines = (next: boolean) => {
    setPreserveLines(next);
    if (mode === "image" && imgState.image?.src && stream.segments.length > 0) {
      void stream.executeImageTranslate({ overridePreserveLines: next });
      return;
    }
    const baseRaw = rawInputBackup ?? sourceText;
    if (baseRaw.trim()) {
      const preview = rebuildParagraphs(baseRaw, { preserveLineBreaks: next });
      setSourceText(preview.map((p) => p.merged).join(next ? "\n" : "\n\n"));
    }
  };

  const handleSwapLanguages = () => {
    if (!fullTranslatedText && sourceLang === "auto") return;
    stream.cancelTranslation(true);
    stream.setNoSourceError(null);
    const mappedSource = normalizeSwappableLang(
      sourceLang !== "auto" ? sourceLang : stream.detectedSourceLang,
    );
    const nextTarget =
      mappedSource || (targetLang.toLowerCase().startsWith("zh") ? "en" : "zh-CN");
    if (fullTranslatedText) {
      setSourceText(fullTranslatedText);
      setRawInputBackup(fullTranslatedText);
    }
    setSourceLang(sourceLang !== "auto" ? targetLang : "auto");
    userChangedTargetLangRef.current = true;
    setTargetLang(nextTarget);
    stream.setDetectedSourceLang(undefined);
  };

  const restoreHistoryEntry = (entry: TranslationHistoryEntry) => {
    stream.cancelTranslation(true);
    stream.setNoSourceError(null);
    setMode("text");
    setSourceText(entry.source);
    setRawInputBackup(entry.source);
    userChangedTargetLangRef.current = true;
    setTargetLang(entry.targetLang);
    stream.setDetectedSourceLang(entry.detectedSourceLang);
    const srcParas = rebuildParagraphs(entry.source, { preserveLineBreaks: preserveLines });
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
    stream.setSegments(nextItems);
    stream.setTranslatedSnapshot({
      text: entry.source,
      targetLang: entry.targetLang,
      routing,
      model: selectedDeployment,
      preserveLines,
    });
  };

  const failedSegments = stream.segments.filter((seg) => Boolean(seg.error));
  const failedSegmentCount = failedSegments.length;
  const hasAnyTranslation = stream.segments.some(
    (seg) =>
      Boolean(seg.translation) &&
      seg.source_kind !== "verbatim" &&
      seg.channel !== "verbatim",
  );
  const allSegmentsFailed =
    !stream.translating &&
    !stream.pendingCloudConfirm &&
    stream.segments.length > 0 &&
    failedSegmentCount > 0 &&
    !hasAnyTranslation &&
    !stream.segments.some((seg) => seg.status === "loading" || seg.status === "pending");
  const firstFailedError = failedSegments[0]?.error;
  const isNoSourceAllFailed = allSegmentsFailed && isNoAvailableSourceError(firstFailedError);
  const noSourceDisplayError =
    stream.noSourceError || (isNoSourceAllFailed ? firstFailedError || null : null);

  const routeOrder = data.route_order || [LOCAL_ROUTE_ID];
  const channels = data.channels || [];
  const routeHealth = data.route_health || {};
  const degradation = useMemo(
    () =>
      resolveRouteDegradation({
        routeOrder,
        channels,
        health: routeHealth,
        localLabel: en ? "Local model" : "本地模型",
      }),
    [routeOrder, channels, routeHealth, en],
  );
  const hasActiveCooldown =
    degradation.problem === "cooldown" && Boolean(degradation.retryAt);
  const [bannerNow, setBannerNow] = useState(() => Date.now());
  useEffect(() => {
    if (!hasActiveCooldown) return;
    setBannerNow(Date.now());
    const id = window.setInterval(() => setBannerNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasActiveCooldown, degradation.retryAt]);

  const hasTopFault = Boolean(noSourceDisplayError || (allSegmentsFailed && !isNoSourceAllFailed));
  const fontSizeMode =
    inputStats.segmentCount === 0 || inputStats.isShortText ? "short" : "normal";

  const handleRetryAllFailed = () => {
    if (mode === "image" && imgState.image && stream.segments.length > 0) {
      void stream.executeImageTranslate({ decoded: imgState.image.decoded });
      return;
    }
    void stream.executeTextStream();
  };

  return (
    <section
      class="panel mg-section mg-translate-section"
      onPaste={handlePaste}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const file = e.dataTransfer?.files?.[0];
        if (file && file.type.startsWith("image/")) imgState.readFileAsDataUrl(file);
      }}
    >
      <PageHeader
        title={en ? "Translate" : "翻译"}
        actions={
          <SegmentedControl
            value={mode}
            onChange={setMode}
            options={[
              { value: "text", label: en ? "Text" : "文本" },
              { value: "image", label: en ? "Image" : "图片" },
            ]}
            ariaLabel={en ? "Translate mode" : "翻译模式"}
          />
        }
      />

      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        style={{ display: "none" }}
        onChange={(e) => {
          const f = (e.currentTarget as HTMLInputElement).files?.[0];
          if (f) imgState.readFileAsDataUrl(f);
          if (fileInputRef.current) fileInputRef.current.value = "";
        }}
      />

      <TranslateToolbar
        uiLang={uiLang}
        en={en}
        sourceLang={sourceLang}
        detectedSourceLang={stream.detectedSourceLang}
        targetLang={targetLang}
        routing={routing}
        hasCloudChannel={hasCloudChannel}
        selectedDeployment={selectedDeployment}
        deployments={data.deployments}
        defaultModelName={data.settings.model}
        preserveLines={preserveLines}
        canSwap={Boolean(fullTranslatedText || sourceLang !== "auto")}
        onSourceLangChange={(value) => {
          if (value === sourceLang) return;
          stream.cancelTranslation(false);
          setSourceLang(value);
          if (value !== "auto") stream.setDetectedSourceLang(undefined);
        }}
        onTargetLangChange={(value) => {
          if (value === targetLang) return;
          stream.cancelTranslation(false);
          userChangedTargetLangRef.current = true;
          setTargetLang(value);
        }}
        onSwap={handleSwapLanguages}
        onRoutingChange={(value) => {
          stream.cancelTranslation(false);
          setRouting(value);
        }}
        onDeploymentChange={(value) => {
          if (value === selectedDeployment) return;
          stream.cancelTranslation(false);
          setSelectedDeployment(value);
        }}
        onPreserveLinesChange={handleTogglePreserveLines}
      />

      <TranslateFaultBanners
        uiLang={uiLang}
        en={en}
        noSourceDisplayError={noSourceDisplayError}
        hasCloudChannel={hasCloudChannel}
        routing={routing}
        routeOrder={routeOrder}
        channels={channels}
        routeHealth={routeHealth}
        nowMs={bannerNow}
        pendingCloudConfirm={Boolean(stream.pendingCloudConfirm)}
        allSegmentsFailed={allSegmentsFailed}
        isNoSourceAllFailed={isNoSourceAllFailed}
        firstFailedError={firstFailedError}
        onNavigate={onNavigate}
        onConfirmCloud={stream.confirmCloudImage}
        onRetryAllFailed={handleRetryAllFailed}
      />

      <TextTranslatePane
        hidden={mode !== "text"}
        uiLang={uiLang}
        en={en}
        sourceText={sourceText}
        fontSizeMode={fontSizeMode}
        inputStats={inputStats}
        translationStore={data.translation_store}
        channels={data.channels}
        displayMode={displayMode}
        segments={stream.segments}
        fullTranslatedText={fullTranslatedText}
        translating={stream.translating}
        isStale={stream.isStale}
        stageProgress={stream.stageProgress}
        stageElapsedMs={stream.stageElapsedMs}
        ocrMs={stream.ocrMs}
        retryingSet={stream.retryingSet}
        retryDeadlines={stream.retryDeadlines}
        nowMs={stream.nowMs}
        history={stream.history}
        hasFault={hasTopFault}
        onDisplayModeChange={setDisplayMode}
        onSourceInput={updateText}
        onSubmit={(overrideText) => void stream.executeTextStream({ overrideText })}
        onCancel={() => {
          stream.cancelTranslation(false, true);
          feedbackStore.setBanner("translate", {
            tone: "info",
            message: en ? "Translation cancelled." : "已取消本次翻译。",
          });
        }}
        onRetrySegment={(seg) => void stream.retrySegment(seg)}
        onRestoreHistory={restoreHistoryEntry}
        onClearHistory={() => stream.setHistory([])}
      />

      <ImageTranslatePane
        hidden={mode !== "image"}
        onNavigate={onNavigate}
        uiLang={uiLang}
        en={en}
        ocr={data.ocr}
        ocrOp={ocrOp}
        ocrInstallError={imgState.ocrInstallError}
        ocrInstallBusy={store.isBusy("translate:ocr-install")}
        ocrCancelBusy={store.isBusy("translate:ocr-cancel")}
        captureBusy={store.isBusy("translate:capture")}
        image={imgState.image}
        imageView={imgState.imageView}
        imageTranslations={imageTranslations}
        cropBox={imgState.cropBox}
        segments={stream.segments}
        sourceText={sourceText}
        fullTranslatedText={fullTranslatedText}
        translating={stream.translating}
        isStale={stream.isStale}
        exportingImage={imgState.exportingImage}
        failedSegmentCount={failedSegmentCount}
        retryingSet={stream.retryingSet}
        retryDeadlines={stream.retryDeadlines}
        nowMs={stream.nowMs}
        hasFault={hasTopFault}
        onPickImage={() => fileInputRef.current?.click()}
        onCaptureScreen={() => void imgState.handleCaptureScreen()}
        onInstallOcr={() => void imgState.handleInstallOcr()}
        onCancelOcr={() => void imgState.handleCancelOcr()}
        onImageViewChange={imgState.setImageView}
        onCropBoxChange={imgState.setCropBox}
        onCancelTranslation={() => stream.cancelTranslation(false)}
        onTranslateImage={() => void stream.executeImageTranslate()}
        onReTranslateEditedText={() =>
          void stream.executeImageTranslate({ useEditedTextOnly: true })
        }
        onExportImage={() => void imgState.handleExportImage()}
        onOpenPreview={() => void imgState.openImagePreview()}
        onRemoveImage={imgState.removeImage}
        onSourceTextChange={(value) => {
          stream.cancelTranslation(false);
          setSourceText(value);
          setRawInputBackup(value);
        }}
        onRetrySegment={(seg) => void stream.retrySegment(seg)}
        onOverlayError={(message) =>
          feedbackStore.setBanner("translate", { tone: "error", message })
        }
      />
    </section>
  );
}
