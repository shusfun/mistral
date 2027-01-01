import { useRef, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtDecisionCard,
  ExtEmptyState,
  ExtSelect,
  ExtStatusBadge,
  ExtTextArea,
  type ExtBannerError,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import {
  TARGET_LANGUAGES,
  copyToClipboard,
  formatBytes,
  toBannerError,
  toSuccessBanner,
} from "../helpers";
import type { TranslateFn } from "../i18n";
import type { StatusResponse, TranslateResponse } from "../types";

export interface TranslateViewProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly status: StatusResponse | null;
  readonly onRefresh: () => Promise<void>;
}

interface HistoryEntry {
  readonly id: string;
  readonly source: string;
  readonly result: string;
  readonly targetLang: string;
  readonly model: string;
}

export function TranslateView({ api, t, status, onRefresh }: TranslateViewProps): ReactNode {
  const defaultTarget = status?.settings?.default_target_lang || "zh-CN";
  const [sourceLang, setSourceLang] = useState<string>("auto");
  const [targetLang, setTargetLang] = useState<string>(defaultTarget);
  const [sourceText, setSourceText] = useState<string>("");
  const [resultText, setResultText] = useState<string>("");
  const [metaText, setMetaText] = useState<string>("");
  const [running, setRunning] = useState<boolean>(false);
  const [ocrBusy, setOcrBusy] = useState<boolean>(false);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const abortRef = useRef<AbortController | null>(null);

  const sourceOptions = [
    { value: "auto", label: t("translate.autoDetect") },
    ...TARGET_LANGUAGES,
  ];

  const runTranslate = async () => {
    const trimmed = sourceText.trim();
    if (!trimmed) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setBanner(null);
    try {
      const res: TranslateResponse = await api.translate(
        {
          text: trimmed,
          source_lang: sourceLang === "auto" ? undefined : sourceLang,
          target_lang: targetLang,
        },
        { signal: controller.signal },
      );
      const joined = (res.segments ?? [])
        .map((seg) => seg.translation ?? (seg.error ? `[${seg.error}]` : ""))
        .join("\n");
      setResultText(joined);
      const model = res.model_used || res.segments?.[0]?.channel || t("common.none");
      const detected = res.detected_source_lang || sourceLang;
      setMetaText(
        t("translate.meta", {
          model,
          lang: detected,
          count: (res.segments ?? []).length,
        }),
      );
      setHistory((prev) => [
        {
          id: `${Date.now()}-${prev.length}`,
          source: trimmed,
          result: joined,
          targetLang,
          model,
        },
        ...prev.slice(0, 19),
      ]);
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setRunning(false);
    }
  };

  const handleCancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setRunning(false);
  };

  const handleCopy = async () => {
    if (!resultText) return;
    if (await copyToClipboard(resultText)) {
      setBanner(toSuccessBanner(t("common.copied")));
    }
  };

  const handleOcrInstall = async () => {
    setOcrBusy(true);
    setBanner(null);
    try {
      await api.ocrInstall();
      setBanner(toSuccessBanner(t("translate.ocrInstallDone")));
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setOcrBusy(false);
    }
  };

  const handleOcrDelete = async () => {
    setOcrBusy(true);
    setBanner(null);
    try {
      await api.ocrDelete();
      setBanner(toSuccessBanner(t("translate.ocrDeleteDone")));
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setOcrBusy(false);
    }
  };

  const ocr = status?.ocr;

  return (
    <div className="ms-stack">
      <div className="ms-header">
        <div>
          <h2 className="ms-title">{t("translate.title")}</h2>
          <p className="ms-subtitle">{t("translate.subtitle")}</p>
        </div>
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />

      <div className="ms-card">
        <div className="ms-row">
          <div className="ms-field">
            <ExtSelect
              label={t("translate.sourceLang")}
              value={sourceLang}
              options={sourceOptions}
              onChange={setSourceLang}
            />
          </div>
          <div className="ms-field">
            <ExtSelect
              label={t("translate.targetLang")}
              value={targetLang}
              options={[...TARGET_LANGUAGES]}
              onChange={setTargetLang}
            />
          </div>
        </div>

        <div className="ms-grid-2">
          <div className="ms-field">
            <span className="ms-field-label">{t("translate.sourcePlaceholder")}</span>
            <ExtTextArea
              rows={7}
              value={sourceText}
              onChange={(e) => setSourceText(e.target.value)}
              placeholder={t("translate.sourcePlaceholder")}
              aria-label={t("translate.sourcePlaceholder")}
            />
          </div>
          <div className="ms-field">
            <span className="ms-field-label">{t("translate.resultLabel")}</span>
            <ExtTextArea
              rows={7}
              value={resultText}
              readOnly
              aria-label={t("translate.resultLabel")}
            />
          </div>
        </div>

        <div className="ms-row-between">
          <div className="ms-row">
            <ExtButton
              icon="play"
              variant="primary"
              busy={running}
              disabled={!sourceText.trim()}
              onClick={() => void runTranslate()}
            >
              {running ? t("translate.running") : t("translate.run")}
            </ExtButton>
            {running ? (
              <ExtButton icon="stop" variant="danger" onClick={handleCancel}>
                {t("common.cancel")}
              </ExtButton>
            ) : null}
            <ExtButton
              variant="ghost"
              disabled={!sourceText && !resultText}
              onClick={() => {
                setSourceText("");
                setResultText("");
                setMetaText("");
              }}
            >
              {t("translate.clear")}
            </ExtButton>
          </div>
          <ExtButton icon="copy" variant="secondary" disabled={!resultText} onClick={() => void handleCopy()}>
            {t("translate.copyResult")}
          </ExtButton>
        </div>
        {metaText ? <div className="ms-muted">{metaText}</div> : null}
      </div>

      <div className="ms-card">
        <div className="ms-row-between">
          <div className="ms-row">
            <h3 className="ms-section-title">{t("translate.ocrSection")}</h3>
            <ExtStatusBadge
              tone={ocr?.installed ? "ok" : "neutral"}
              label={
                ocr?.installed
                  ? t("translate.ocrInstalled", {
                      engine: ocr.engine || "OCR",
                      size: formatBytes(ocr.disk_bytes),
                    })
                  : t("translate.ocrMissing", { size: formatBytes(ocr?.download_bytes) })
              }
            />
          </div>
          <div className="ms-row">
            {ocr?.installed ? (
              <ExtButton icon="trash" variant="danger" busy={ocrBusy} onClick={() => void handleOcrDelete()}>
                {t("translate.ocrDelete")}
              </ExtButton>
            ) : (
              <ExtButton icon="download" variant="secondary" busy={ocrBusy} onClick={() => void handleOcrInstall()}>
                {t("translate.ocrInstall")}
              </ExtButton>
            )}
          </div>
        </div>
        <div className="ms-note">{t("translate.nativeNote")}</div>
      </div>

      <div className="ms-card">
        <h3 className="ms-section-title">{t("translate.historyTitle", { count: history.length })}</h3>
        {history.length === 0 ? (
          <ExtEmptyState summary={t("translate.historyEmpty")} />
        ) : (
          <div className="ms-stack-sm">
            {history.map((item) => (
              <ExtDecisionCard
                key={item.id}
                density="row"
                title={item.source.slice(0, 80)}
                summary={item.result.slice(0, 120)}
                metric={`${item.targetLang} · ${item.model}`}
                actions={
                  <ExtButton
                    variant="ghost"
                    onClick={() => {
                      setSourceText(item.source);
                      setResultText(item.result);
                      setTargetLang(item.targetLang);
                    }}
                  >
                    {t("translate.restore")}
                  </ExtButton>
                }
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
