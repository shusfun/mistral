import { useEffect, useId, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtCallout,
  ExtConfirmDialog,
  ExtFormRow,
  ExtSearchField,
  ExtSelect,
  ExtSettingRow,
  ExtSwitch,
  ExtTextArea,
  ExtTextField,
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

export function SettingsView({
  api,
  t,
  status,
  onRefresh,
  onToast,
}: SettingsViewProps): ReactNode {
  const settings = status?.settings;
  const idPrefix = useId();
  const idleMinutesId = `${idPrefix}-idle-minutes`;
  const maxDeploymentsId = `${idPrefix}-max-deployments`;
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

  const parsedIdleMinutes = parseNonNegativeInt(idleMinutes);
  const parsedMaxDeployments = parsePositiveInt(maxDeployments);

  const saveAll = async () => {
    setBusy("save");
    setBanner(null);
    try {
      const idle = parsedIdleMinutes ?? 10;
      const maxDep = parsedMaxDeployments ?? 1;
      await api.settingsSave({
        default_target_lang: defaultTargetLang,
        language: uiLang,
        idle_minutes: idle,
        max_running_deployments: maxDep,
        auto_start: autoStart,
        mirrors: splitNonEmptyLines(mirrorsText),
        allowed_extensions: splitNonEmptyLines(allowedExtText),
      });
      onToast?.(t("common.saved"), "ok");
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const cleanupTemp = async () => {
    setBusy("cleanup");
    setBanner(null);
    try {
      await api.storageCleanup();
      onToast?.(t("settings.cleanupTempDone"), "ok");
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const clearUsage = async () => {
    setBusy("usage");
    setBanner(null);
    try {
      await api.usageClear();
      onToast?.(t("settings.clearUsageDone"), "ok");
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const confirmReset = async () => {
    setBusy("reset");
    setBanner(null);
    try {
      await api.settingsReset();
      setResetOpen(false);
      onToast?.(t("settings.resetDone"), "ok");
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
          <ExtSearchField
            value={search}
            onChange={setSearch}
            label={t("settings.searchPlaceholder")}
            placeholder={t("settings.searchPlaceholder")}
          />
          <ExtButton size="sm" variant="primary" busy={busy === "save"} onClick={() => void saveAll()}>
            {t("common.save")}
          </ExtButton>
        </div>
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />

      {matches(`${t("settings.group.general")} ${t("settings.defaultTargetLang")} ${t("settings.uiLanguage")} language target`) ? (
        <div className="ms-card">
          <h3 className="ms-section-title">{t("settings.group.general")}</h3>
          <div className="ms-grid-2">
            <ExtFormRow layout="stack" label={<span className="ms-field-label">{t("settings.defaultTargetLang")}</span>}>
              <ExtSelect
                label={t("settings.defaultTargetLang")}
                value={defaultTargetLang}
                options={getTargetLanguageOptions(t)}
                onChange={setDefaultTargetLang}
              />
            </ExtFormRow>
            <ExtFormRow layout="stack" label={<span className="ms-field-label">{t("settings.uiLanguage")}</span>}>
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
            </ExtFormRow>
          </div>
        </div>
      ) : null}

      {matches(`${t("settings.group.runtime")} ${t("settings.idleMinutes")} ${t("settings.maxDeployments")} ${t("settings.autoStart")} runtime idle`) ? (
        <div className="ms-card">
          <h3 className="ms-section-title">{t("settings.group.runtime")}</h3>
          <div className="ms-grid-2">
            <ExtFormRow layout="stack" label={t("settings.idleMinutes")} htmlFor={idleMinutesId}>
              <ExtTextField
                id={idleMinutesId}
                type="number"
                min={0}
                inputMode="numeric"
                mono
                value={idleMinutes}
                aria-invalid={parsedIdleMinutes === null}
                onChange={(e) => setIdleMinutes(e.target.value)}
                aria-label={t("settings.idleMinutes")}
              />
            </ExtFormRow>
            <ExtFormRow layout="stack" label={t("settings.maxDeployments")} htmlFor={maxDeploymentsId}>
              <ExtTextField
                id={maxDeploymentsId}
                type="number"
                min={1}
                inputMode="numeric"
                mono
                value={maxDeployments}
                aria-invalid={parsedMaxDeployments === null}
                onChange={(e) => setMaxDeployments(e.target.value)}
                aria-label={t("settings.maxDeployments")}
              />
            </ExtFormRow>
          </div>
          <ExtSettingRow title={t("settings.autoStart")} hint={t("settings.autoStartHint")}>
            <ExtSwitch
              checked={autoStart}
              onChange={setAutoStart}
              label={t("settings.autoStart")}
            />
          </ExtSettingRow>
        </div>
      ) : null}

      {matches(`${t("settings.group.network")} ${t("settings.mirrors")} ${t("settings.allowedExtensions")} mirror extension`) ? (
        <div className="ms-card">
          <h3 className="ms-section-title">{t("settings.group.network")}</h3>
          <div className="ms-grid-2">
            <ExtFormRow layout="stack" label={t("settings.mirrors")}>
              <ExtTextArea
                rows={4}
                value={mirrorsText}
                onChange={(e) => setMirrorsText(e.target.value)}
                aria-label={t("settings.mirrors")}
              />
            </ExtFormRow>
            <ExtFormRow layout="stack" label={t("settings.allowedExtensions")}>
              <ExtTextArea
                rows={4}
                value={allowedExtText}
                onChange={(e) => setAllowedExtText(e.target.value)}
                aria-label={t("settings.allowedExtensions")}
              />
            </ExtFormRow>
          </div>
        </div>
      ) : null}

      {matches(`${t("settings.group.storage")} ${t("settings.cleanupTemp")} ${t("settings.clearUsage")} ${t("settings.resetBtn")} storage temp reset`) ? (
        <div className="ms-card">
          <h3 className="ms-section-title">{t("settings.group.storage")}</h3>
          <div className="ms-kv-inline">
            <span className="ms-kv-inline-label">{t("settings.tempStorage")}</span>
            <span className="ms-mono">{formatBytes(tempBytes)}</span>
          </div>
          <div className="ms-row">
            <ExtButton icon="trash" size="sm" variant="secondary" busy={busy === "cleanup"} onClick={() => void cleanupTemp()}>
              {t("settings.cleanupTemp")}
            </ExtButton>
            <ExtButton icon="database" size="sm" variant="secondary" busy={busy === "usage"} onClick={() => void clearUsage()}>
              {t("settings.clearUsage")}
            </ExtButton>
            <ExtButton icon="restore" size="sm" variant="secondary" onClick={() => setResetOpen(true)}>
              {t("settings.resetBtn")}
            </ExtButton>
          </div>
        </div>
      ) : null}

      <div className="ms-card">
        <h3 className="ms-section-title">{t("settings.group.managed")}</h3>
        <ExtCallout tone="neutral">{t("settings.managedNote")}</ExtCallout>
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
