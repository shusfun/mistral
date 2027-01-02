import { useEffect, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtConfirmDialog,
  ExtDecisionCard,
  ExtKeyValueRow,
  ExtSearchField,
  ExtSelect,
  ExtTextArea,
  type ExtBannerError,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import {
  formatBytes,
  getLanguageLabel,
  getTargetLanguageOptions,
  parseNonNegativeInt,
  parsePositiveInt,
  splitNonEmptyLines,
  toBannerError,
  toSuccessBanner,
  type NotifyToast,
} from "../helpers";
import type { TranslateFn } from "../i18n";
import type { ManagerSettings, StatusResponse } from "../types";

export interface SettingsViewProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly status: StatusResponse | null;
  readonly onRefresh: () => Promise<void>;
  readonly onToast?: NotifyToast;
}

export function SettingsView({ api, t, status, onRefresh }: SettingsViewProps): ReactNode {
  const settings = status?.settings;
  const [search, setSearch] = useState<string>("");
  const [defaultTargetLang, setDefaultTargetLang] = useState<string>(settings?.default_target_lang || "zh-CN");
  const [uiLang, setUiLang] = useState<ManagerSettings["language"]>(settings?.language || "");
  const [idleMinutes, setIdleMinutes] = useState<string>(String(settings?.idle_minutes ?? 10));
  const [maxDeployments, setMaxDeployments] = useState<string>(String(settings?.max_running_deployments ?? 1));
  const [autoStart, setAutoStart] = useState<boolean>(Boolean(settings?.auto_start));
  const [mirrorsText, setMirrorsText] = useState<string>((settings?.mirrors ?? []).join("\n"));
  const [allowedExtText, setAllowedExtText] = useState<string>((settings?.allowed_extensions ?? []).join("\n"));
  const [resetOpen, setResetOpen] = useState<boolean>(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);

  useEffect(() => {
    if (!settings) return;
    setDefaultTargetLang(settings.default_target_lang || "zh-CN");
    setUiLang(settings.language || "");
    setIdleMinutes(String(settings.idle_minutes ?? 10));
    setMaxDeployments(String(settings.max_running_deployments ?? 1));
    setAutoStart(Boolean(settings.auto_start));
    setMirrorsText((settings.mirrors ?? []).join("\n"));
    setAllowedExtText((settings.allowed_extensions ?? []).join("\n"));
  }, [settings]);

  const matches = (keywords: string): boolean => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return keywords.toLowerCase().includes(q);
  };

  const saveAll = async () => {
    setBusy("save");
    setBanner(null);
    try {
      const idle = parseNonNegativeInt(idleMinutes) ?? 10;
      const maxDep = parsePositiveInt(maxDeployments) ?? 1;
      await api.settingsSave({
        default_target_lang: defaultTargetLang,
        language: uiLang,
        idle_minutes: idle,
        max_running_deployments: maxDep,
        auto_start: autoStart,
        mirrors: splitNonEmptyLines(mirrorsText),
        allowed_extensions: splitNonEmptyLines(allowedExtText),
      });
      setBanner(toSuccessBanner(t("common.saved")));
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const cleanupTemp = async () => {
    setBusy("cleanup");
    try {
      await api.storageCleanup();
      setBanner(toSuccessBanner(t("settings.cleanupTempDone")));
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const clearUsage = async () => {
    setBusy("usage");
    try {
      await api.usageClear();
      setBanner(toSuccessBanner(t("settings.clearUsageDone")));
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const confirmReset = async () => {
    setBusy("reset");
    try {
      await api.settingsReset();
      setResetOpen(false);
      setBanner(toSuccessBanner(t("settings.resetDone")));
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const tempBytes = status?.temp_storage?.total_bytes ?? status?.temp_storage?.bytes ?? 0;

  return (
    <div className="ms-stack">
      <div className="ms-header">
        <div>
          <h2 className="ms-title">{t("settings.title")}</h2>
          <p className="ms-subtitle">{t("settings.subtitle")}</p>
        </div>
        <div className="ms-row">
          <ExtSearchField value={search} onChange={setSearch} label={t("settings.searchPlaceholder")} placeholder={t("settings.searchPlaceholder")} />
          <ExtButton variant="primary" busy={busy === "save"} onClick={() => void saveAll()}>
            {t("common.save")}
          </ExtButton>
        </div>
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />

      {matches(`${t("settings.group.general")} ${t("settings.defaultTargetLang")} ${t("settings.uiLanguage")} language target`) ? (
        <div className="ms-card">
          <h3 className="ms-section-title">{t("settings.group.general")}</h3>
          <div className="ms-row">
            <div className="ms-field">
              <span className="ms-field-label">{t("settings.defaultTargetLang")}</span>
              <ExtSelect
                label={t("settings.defaultTargetLang")}
                value={defaultTargetLang}
                options={getTargetLanguageOptions(t)}
                onChange={setDefaultTargetLang}
              />
            </div>
            <div className="ms-field">
              <span className="ms-field-label">{t("settings.uiLanguage")}</span>
              <ExtSelect<ManagerSettings["language"]>
                label={t("settings.uiLanguage")}
                value={uiLang}
                options={[
                  { value: "", label: getLanguageLabel("", t) },
                  { value: "zh-CN", label: getLanguageLabel("zh-CN", t) },
                  { value: "en-US", label: getLanguageLabel("en-US", t) },
                ]}
                onChange={setUiLang}
              />
            </div>
          </div>
        </div>
      ) : null}

      {matches(`${t("settings.group.runtime")} ${t("settings.idleMinutes")} ${t("settings.maxDeployments")} ${t("settings.autoStart")} runtime idle`) ? (
        <div className="ms-card">
          <h3 className="ms-section-title">{t("settings.group.runtime")}</h3>
          <div className="ms-row">
            <div className="ms-field">
              <span className="ms-field-label">{t("settings.idleMinutes")}</span>
              <ExtTextArea rows={1} value={idleMinutes} onChange={(e) => setIdleMinutes(e.target.value)} aria-label={t("settings.idleMinutes")} />
            </div>
            <div className="ms-field">
              <span className="ms-field-label">{t("settings.maxDeployments")}</span>
              <ExtTextArea rows={1} value={maxDeployments} onChange={(e) => setMaxDeployments(e.target.value)} aria-label={t("settings.maxDeployments")} />
            </div>
          </div>
          <ExtDecisionCard
            density="row"
            title={t("settings.autoStart")}
            checked={autoStart}
            onCheckedChange={setAutoStart}
          />
        </div>
      ) : null}

      {matches(`${t("settings.group.network")} ${t("settings.mirrors")} ${t("settings.allowedExtensions")} mirror extension`) ? (
        <div className="ms-card">
          <h3 className="ms-section-title">{t("settings.group.network")}</h3>
          <div className="ms-grid-2">
            <div className="ms-field">
              <span className="ms-field-label">{t("settings.mirrors")}</span>
              <ExtTextArea rows={4} value={mirrorsText} onChange={(e) => setMirrorsText(e.target.value)} aria-label={t("settings.mirrors")} />
            </div>
            <div className="ms-field">
              <span className="ms-field-label">{t("settings.allowedExtensions")}</span>
              <ExtTextArea rows={4} value={allowedExtText} onChange={(e) => setAllowedExtText(e.target.value)} aria-label={t("settings.allowedExtensions")} />
            </div>
          </div>
        </div>
      ) : null}

      {matches(`${t("settings.group.storage")} ${t("settings.cleanupTemp")} ${t("settings.clearUsage")} ${t("settings.resetBtn")} storage temp reset`) ? (
        <div className="ms-card">
          <h3 className="ms-section-title">{t("settings.group.storage")}</h3>
          <ExtKeyValueRow label={t("settings.tempStorage")} value={formatBytes(tempBytes)} mono />
          <div className="ms-row">
            <ExtButton icon="trash" variant="secondary" busy={busy === "cleanup"} onClick={() => void cleanupTemp()}>
              {t("settings.cleanupTemp")}
            </ExtButton>
            <ExtButton variant="secondary" busy={busy === "usage"} onClick={() => void clearUsage()}>
              {t("settings.clearUsage")}
            </ExtButton>
            <ExtButton variant="danger-solid" onClick={() => setResetOpen(true)}>
              {t("settings.resetBtn")}
            </ExtButton>
          </div>
        </div>
      ) : null}

      <div className="ms-card">
        <h3 className="ms-section-title">{t("settings.group.managed")}</h3>
        <div className="ms-note">{t("settings.managedNote")}</div>
      </div>

      <ExtConfirmDialog
        open={resetOpen}
        title={t("settings.resetTitle")}
        consequence={t("settings.resetBody")}
        confirmLabel={t("settings.resetBtn")}
        cancelLabel={t("common.cancel")}
        danger
        busy={busy === "reset"}
        onConfirm={() => void confirmReset()}
        onCancel={() => setResetOpen(false)}
      />
    </div>
  );
}
