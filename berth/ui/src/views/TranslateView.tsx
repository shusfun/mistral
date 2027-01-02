import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtCallout,
  ExtSegmented,
  ExtSelect,
  ExtSwitch,
  ExtTagPill,
  ExtTextArea,
  ExtToolbar,
  ExtToolbarSpacer,
  type ExtBannerError,
  type ExtensionFilesApi,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import { copyToClipboard, getTargetLanguageOptions, isServiceOfflineError, toBannerError, type NotifyToast } from "../helpers";
import type { TranslateFn } from "../i18n";
import {
  DEFAULT_TRANSLATE_LIMITS,
  applyStreamEvent,
  computeSegmentPlan,
  createSidecarRequestId,
  evaluateInputLimits,
  type StreamSegmentItem,
  type TranslateLimits,
} from "../translate/stream";
import type { StatusResponse } from "../types";
import { TranslateHistoryCard, type TranslateHistoryEntry } from "./TranslateHistoryCard";
import { TranslateImagePane } from "./TranslateImagePane";

export interface TranslateViewProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly status: StatusResponse | null;
  readonly locale?: string;
  readonly files?: ExtensionFilesApi;
  readonly serviceOffline?: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onToast?: NotifyToast;
}

type TranslateTabMode = "text" | "image";
type RoutingMode = "auto" | "local-only" | "cloud-only";
type ResultDisplayMode = "parallel" | "translated";

export function TranslateView({ api, t, status, locale, files, serviceOffline = false, onRefresh, onToast }: TranslateViewProps): ReactNode {
  const defaultTarget = status?.settings?.default_target_lang || "zh-CN";
  const [mode, setMode] = useState<TranslateTabMode>("text");
  const [sourceLang, setSourceLang] = useState<string>("auto");
  const [targetLang, setTargetLang] = useState<string>(defaultTarget);
  const [routing, setRouting] = useState<RoutingMode>("auto");
  const [selectedDeployment, setSelectedDeployment] = useState<string>("");
  const [preserveLines, setPreserveLines] = useState<boolean>(false);
  const [displayMode, setDisplayMode] = useState<ResultDisplayMode>("parallel");

  const [sourceText, setSourceText] = useState<string>("");
  const [segments, setSegments] = useState<StreamSegmentItem[]>([]);
  const [stageNote, setStageNote] = useState<string>("");
  const [metaText, setMetaText] = useState<string>("");
  const [running, setRunning] = useState<boolean>(false);
  const [limits, setLimits] = useState<TranslateLimits>(DEFAULT_TRANSLATE_LIMITS);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);
  const [history, setHistory] = useState<TranslateHistoryEntry[]>([]);
  const [retryDeadlines, setRetryDeadlines] = useState<Record<number, number>>({});
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const abortRef = useRef<AbortController | null>(null);
  const activeReqIdRef = useRef<string | null>(null);
  const lastConfigKeyRef = useRef<string>("");
  const segmentsRef = useRef<StreamSegmentItem[]>([]);
  segmentsRef.current = segments;

  useEffect(() => {
    if (serviceOffline) return;
    let cancelled = false;
    void api.capabilities()
      .then((cap) => {
        if (cancelled || !cap.limits) return;
        setLimits({
          max_segments: cap.limits.max_segments || DEFAULT_TRANSLATE_LIMITS.max_segments,
          max_segment_chars: cap.limits.max_segment_chars || DEFAULT_TRANSLATE_LIMITS.max_segment_chars,
          max_total_chars: cap.limits.max_total_chars || DEFAULT_TRANSLATE_LIMITS.max_total_chars,
        });
      })
      .catch((err) => {
        if (cancelled || isServiceOfflineError(err)) return;
        // capabilities is best-effort; retain DEFAULT_TRANSLATE_LIMITS silently on failure
      });
    return () => {
      cancelled = true;
    };
  }, [api, serviceOffline]);

  const hasPendingCooldown = Object.values(retryDeadlines).some((ts) => ts > nowMs);
  useEffect(() => {
    if (!hasPendingCooldown) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [hasPendingCooldown]);

  const inputEval = useMemo(
    () => evaluateInputLimits(sourceText, preserveLines, limits),
    [sourceText, preserveLines, limits],
  );

  const deployments = status?.deployments ?? [];
  const targetOptions = useMemo(() => getTargetLanguageOptions(t), [t]);
  const sourceOptions = useMemo(
    () => [{ value: "auto", label: t("translate.autoDetect") }, ...targetOptions],
    [t, targetOptions],
  );
  const routingOptions: Array<{ value: RoutingMode; label: string }> = [
    { value: "auto", label: t("translate.routingAuto") },
    { value: "local-only", label: t("translate.routingLocal") },
    { value: "cloud-only", label: t("translate.routingCloud") },
  ];

  const handleCancel = useCallback(() => {
    const reqId = activeReqIdRef.current;
    activeReqIdRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    if (reqId) {
      void api.cancelRequest(reqId).catch(() => {});
    }
    setRunning(false);
    setStageNote("");
    setSegments((prev) =>
      prev.map((seg) => (seg.status === "loading" ? { ...seg, status: "pending" } : seg)),
    );
  }, [api]);

  useEffect(() => {
    return () => {
      const reqId = activeReqIdRef.current;
      activeReqIdRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
      if (reqId) {
        void api.cancelRequest(reqId).catch(() => {});
      }
    };
  }, [api]);

  useEffect(() => {
    if (!running) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        handleCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [running, handleCancel]);

  const runStreamSegments = useCallback(
    async (
      initialItems: StreamSegmentItem[],
      toTranslate: Array<{ index: number; source: string; priority: number }>,
      fullSource: string,
      recordHistory = true,
    ) => {
      if (toTranslate.length === 0) {
        setSegments(initialItems);
        return;
      }
      abortRef.current?.abort();
      const controller = new AbortController();
      const requestId = createSidecarRequestId("ms");
      abortRef.current = controller;
      activeReqIdRef.current = requestId;
      setRunning(true);
      setBanner(null);
      setStageNote("");
      setSegments(initialItems);

      let latestSegments = initialItems;
      let detectedLang = sourceLang;

      try {
        await api.translateStream(
          {
            source_lang: sourceLang === "auto" ? undefined : sourceLang,
            target_lang: targetLang,
            domain: "*",
            routing,
            model: selectedDeployment || undefined,
            segments: toTranslate,
          },
          {
            requestId,
            signal: controller.signal,
            onEvent: (ev) => {
              if (activeReqIdRef.current !== requestId) return;
              if (ev.type === "stage") {
                const stageText = ev.stage || ev.state || "";
                const sec = typeof ev.elapsed_ms === "number" ? ` (${(ev.elapsed_ms / 1000).toFixed(1)}s)` : "";
                setStageNote(t("translate.stageProgress", { stage: stageText + sec }));
              } else if (ev.type === "segment") {
                setStageNote("");
                latestSegments = applyStreamEvent(latestSegments, ev);
                setSegments(latestSegments);
                if (ev.detected_source_lang) detectedLang = ev.detected_source_lang;
                if (ev.error && typeof ev.retry_after_seconds === "number" && ev.retry_after_seconds > 0) {
                  setRetryDeadlines((prev) => ({
                    ...prev,
                    [ev.index]: Date.now() + ev.retry_after_seconds! * 1000,
                  }));
                }
              } else if (ev.type === "done") {
                if (ev.detected_source_lang) detectedLang = ev.detected_source_lang;
              }
            },
          },
        );
        if (activeReqIdRef.current !== requestId) return;
        const joined = latestSegments
          .map((seg) => seg.translation ?? (seg.error ? `[${seg.error}]` : ""))
          .join("\n");
        const model =
          latestSegments.find((s) => s.model)?.model ||
          latestSegments.find((s) => s.channel)?.channel ||
          t("common.none");
        setMetaText(
          t("translate.meta", {
            model,
            lang: detectedLang,
            count: latestSegments.length,
          }),
        );
        if (recordHistory && fullSource.trim() && joined.trim()) {
          setHistory((prev) => [
            {
              id: `${Date.now()}-${prev.length}`,
              source: fullSource,
              result: joined,
              targetLang,
              model,
              segments: latestSegments,
            },
            ...prev.slice(0, 19),
          ]);
        }
      } catch (err) {
        if (activeReqIdRef.current === requestId) {
          setBanner(toBannerError(err, t));
          setSegments((prev) =>
            prev.map((seg) => (seg.status === "loading" ? { ...seg, status: "pending" } : seg)),
          );
        }
      } finally {
        if (activeReqIdRef.current === requestId) {
          activeReqIdRef.current = null;
          abortRef.current = null;
          setRunning(false);
          setStageNote("");
        }
      }
    },
    [api, routing, selectedDeployment, sourceLang, t, targetLang],
  );

  const runTranslate = async () => {
    const trimmed = sourceText.trim();
    if (!trimmed) return;
    if (inputEval.exceeded) {
      setBanner({
        kind: "business",
        message: t("translate.limitExceeded", {
          segments: limits.max_segments,
          chars: limits.max_total_chars,
        }),
      });
      return;
    }
    const cfgKey = `${sourceLang}|${targetLang}|${routing}|${selectedDeployment}|${preserveLines}`;
    const reuse = lastConfigKeyRef.current === cfgKey;
    lastConfigKeyRef.current = cfgKey;
    const plan = computeSegmentPlan(inputEval.paragraphs, segmentsRef.current, reuse);
    await runStreamSegments(plan.items, plan.toTranslate, trimmed);
  };

  const retrySingleSegment = async (segIndex: number) => {
    const target = segmentsRef.current[segIndex];
    if (!target || running) return;
    const next = segmentsRef.current.map((s) =>
      s.index === segIndex ? { ...s, status: "loading" as const, error: undefined } : s,
    );
    await runStreamSegments(next, [{ index: segIndex, source: target.source, priority: 1 }], sourceText.trim(), false);
  };

  const resultText = useMemo(
    () =>
      segments
        .map((seg) => seg.translation ?? (seg.error ? `[${seg.error}]` : ""))
        .filter((line) => line.length > 0)
        .join("\n"),
    [segments],
  );

  const handleCopy = async () => {
    if (!resultText) return;
    if (await copyToClipboard(resultText)) {
      onToast?.(t("common.copied"), "ok");
    }
  };

  const handleSwapLang = () => {
    if (sourceLang === "auto") return;
    const prevSource = sourceLang;
    setSourceLang(targetLang);
    setTargetLang(prevSource);
  };

  return (
    <div className="ms-stack">
      <div className="ms-header">
        <div>
          <h2 className="ms-title">{t("translate.title")}</h2>
          <p className="ms-subtitle">{t("translate.subtitle")}</p>
        </div>
        <ExtSegmented<TranslateTabMode>
          ariaLabel={t("translate.title")}
          value={mode}
          onChange={(nextMode) => {
            if (nextMode !== mode && running) handleCancel();
            setMode(nextMode);
          }}
          options={[
            { value: "text", label: t("translate.modeText") },
            { value: "image", label: t("translate.modeImage") },
          ]}
        />
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />

      <div className="ms-card">
        <div className="ms-form-action-row">
          <div className="ms-field">
            <span className="ms-field-label">{t("translate.sourceLang")}</span>
            <ExtSelect label={t("translate.sourceLang")} value={sourceLang} options={sourceOptions} onChange={setSourceLang} />
          </div>
          <ExtButton
            size="sm"
            variant="secondary"
            disabled={sourceLang === "auto"}
            disabledReason={sourceLang === "auto" ? t("translate.autoDetect") : undefined}
            onClick={handleSwapLang}
          >
            {t("translate.swapLang")}
          </ExtButton>
          <div className="ms-field">
            <span className="ms-field-label">{t("translate.targetLang")}</span>
            <ExtSelect
              label={t("translate.targetLang")}
              value={targetLang}
              options={targetOptions}
              onChange={setTargetLang}
            />
          </div>
          <div className="ms-field">
            <span className="ms-field-label">{t("translate.routingLabel")}</span>
            <ExtSelect<RoutingMode>
              label={t("translate.routingLabel")}
              value={routing}
              options={routingOptions}
              onChange={setRouting}
            />
          </div>
          {deployments.length > 1 && routing !== "cloud-only" ? (
            <div className="ms-field">
              <span className="ms-field-label">{t("translate.deploymentLabel")}</span>
              <ExtSelect
                label={t("translate.deploymentLabel")}
                value={selectedDeployment}
                options={[
                  { value: "", label: t("translate.deploymentAuto") },
                  ...deployments.map((d) => ({ value: d.id, label: d.model_name || d.id })),
                ]}
                onChange={setSelectedDeployment}
              />
            </div>
          ) : null}
          <div className="ms-field-inline">
            <ExtSwitch
              label={t("translate.preserveLines")}
              checked={preserveLines}
              onChange={setPreserveLines}
            />
            <span className="ms-field-label">{t("translate.preserveLines")}</span>
          </div>
        </div>
      </div>

      {mode === "image" ? (
        <TranslateImagePane
          api={api}
          t={t}
          status={status}
          locale={locale}
          files={files}
          sourceLang={sourceLang}
          targetLang={targetLang}
          routing={routing}
          selectedDeployment={selectedDeployment}
          preserveLines={preserveLines}
          onRefresh={onRefresh}
          onToast={onToast}
        />
      ) : (
        <div className="ms-stack">
          {stageNote ? <ExtCallout tone="info">{stageNote}</ExtCallout> : null}

          <div className="ms-card">
            <div className="ms-grid-2">
              <div className="ms-field">
                <div className="ms-pane-head">
                  <span className="ms-field-label">{t("translate.sourceLabel")}</span>
                </div>
                <ExtTextArea
                  rows={8}
                  value={sourceText}
                  onChange={(e) => setSourceText(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                      e.preventDefault();
                      void runTranslate();
                    }
                  }}
                  placeholder={t("translate.sourcePlaceholder")}
                  aria-label={t("translate.sourceLabel")}
                />
                <span className="ms-muted">
                  {t("translate.inputStats", {
                    segments: inputEval.translatableCount.toLocaleString(),
                    maxSegments: limits.max_segments.toLocaleString(),
                    chars: inputEval.totalChars.toLocaleString(),
                    maxChars: limits.max_total_chars.toLocaleString(),
                  })}
                </span>
              </div>

              <div className="ms-field">
                <div className="ms-pane-head">
                  <span className="ms-field-label">{t("translate.resultLabel")}</span>
                  <ExtSegmented<ResultDisplayMode>
                    ariaLabel={t("translate.resultLabel")}
                    value={displayMode}
                    onChange={setDisplayMode}
                    options={[
                      { value: "parallel", label: t("translate.viewParallel") },
                      { value: "translated", label: t("translate.viewTranslatedOnly") },
                    ]}
                  />
                </div>
                {displayMode === "translated" || segments.length === 0 ? (
                  <ExtTextArea rows={8} value={resultText} readOnly aria-label={t("translate.resultLabel")} />
                ) : (
                  <div className="ms-segment-list">
                    {segments.map((seg) => {
                      const deadline = retryDeadlines[seg.index] ?? 0;
                      const waitSec = deadline > nowMs ? Math.ceil((deadline - nowMs) / 1000) : 0;
                      return (
                        <div key={seg.index} className="ms-segment-card">
                          <div className="ms-row-between">
                            <span className="ms-muted">{`#${seg.index + 1}`}</span>
                            <div className="ms-row">
                              {seg.source_kind ? <ExtTagPill label={seg.source_kind} tone="info" /> : null}
                              {seg.channel && seg.channel !== seg.source_kind ? (
                                <ExtTagPill label={seg.channel} tone="muted" />
                              ) : null}
                            </div>
                          </div>
                          {seg.source_kind === "verbatim" ? (
                            <pre className="ms-code-block">
                              <code>{seg.source}</code>
                            </pre>
                          ) : (
                            <div className="ms-stack-sm">
                              <div className="ms-muted">{seg.source}</div>
                              {seg.status === "loading" ? (
                                <span className="ms-muted">{t("translate.running")}</span>
                              ) : seg.status === "error" ? (
                                <div className="ms-row-between">
                                  <span className="ms-error-text">{seg.error || t("status.error")}</span>
                                  <ExtButton
                                    size="sm"
                                    variant="secondary"
                                    disabled={running || waitSec > 0}
                                    disabledReason={
                                      waitSec > 0
                                        ? t("translate.retryCooldown", { seconds: waitSec })
                                        : running
                                          ? t("translate.running")
                                          : undefined
                                    }
                                    onClick={() => void retrySingleSegment(seg.index)}
                                  >
                                    {waitSec > 0
                                      ? t("translate.retryCooldown", { seconds: waitSec })
                                      : t("translate.retrySegment")}
                                  </ExtButton>
                                </div>
                              ) : (
                                <div className="ms-segment-translation">{seg.translation || t("common.none")}</div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            <ExtToolbar ariaLabel={t("translate.title")}>
              <ExtButton
                size="md"
                icon="play"
                variant="primary"
                busy={running}
                disabled={!sourceText.trim() || inputEval.exceeded}
                disabledReason={
                  inputEval.exceeded
                    ? t("translate.limitExceeded", { segments: limits.max_segments, chars: limits.max_total_chars })
                    : undefined
                }
                onClick={() => void runTranslate()}
              >
                {running ? t("translate.running") : t("translate.run")}
              </ExtButton>
              {running ? (
                <ExtButton size="md" icon="stop" variant="danger" onClick={handleCancel}>
                  {t("translate.cancelShortcut")}
                </ExtButton>
              ) : null}
              <ExtButton
                size="sm"
                variant="secondary"
                disabled={!sourceText && segments.length === 0}
                onClick={() => {
                  setSourceText("");
                  setSegments([]);
                  setMetaText("");
                  setStageNote("");
                }}
              >
                {t("translate.clear")}
              </ExtButton>
              <ExtToolbarSpacer />
              <ExtButton size="sm" icon="copy" variant="secondary" disabled={!resultText} onClick={() => void handleCopy()}>
                {t("translate.copyResult")}
              </ExtButton>
            </ExtToolbar>
            {metaText ? <div className="ms-muted">{metaText}</div> : null}
          </div>

          <TranslateHistoryCard
            t={t}
            history={history}
            onClear={() => setHistory([])}
            onRestore={(item) => {
              setSourceText(item.source);
              setSegments([...item.segments]);
              setTargetLang(item.targetLang);
            }}
          />
        </div>
      )}
    </div>
  );
}
