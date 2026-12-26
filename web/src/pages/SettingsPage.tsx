import { useEffect, useRef, useState } from "preact/hooks";
import {
  Button,
  FeedbackBanner,
  IconDownload,
  IconRefresh,
  IconTrash,
  NumberStepper,
  SegmentedControl,
  Select,
  SettingGroup,
  SettingRow,
  Switch,
  TextInput,
  Textarea,
  applyTheme,
  confirmAction,
  feedbackStore,
  formatBytes,
  runTracked,
  toast,
  useFeedbackStore,
} from "@shared/design-system";
import sharedRules from "@shared/translation-rules.json";
import { ApiError, api, isDesktopMode, nativeCommand, traceUiSave } from "../api";
import { OperationProgress } from "../components/OperationProgress";
import { GlossarySection } from "../components/GlossarySection";
import { t, toUiLang, type ManagerLocale } from "../i18n";
import {
  normalizeTempStorage,
  resolveTaskTriggerError,
  selectUpdateCard,
} from "../long-task";
import { formatOperationKind, pickOperation } from "../operation-labels";
import { formatOcrSizeLabel } from "../translate-input";
import type { OperationItem, StatusResponse } from "../types";
import { formatVersionLabel, parseUpdateCheck, type UpdateCheckView } from "../update-check";
import { PageHeader, StatusDot, Tag } from "../ui/primitives";
import { formatCount } from "../llm-api";

export type { UpdateCheckView } from "../update-check";

export function SettingsPage({
  data,
  locale,
  active = true,
  themePreview,
  trayUpdateCheck,
  onRefresh,
  onLocaleSaved,
  onThemePreview,
  onManagerQuit,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
  active?: boolean;
  themePreview?: "system" | "light" | "dark" | null;
  trayUpdateCheck: { result?: UpdateCheckView; error?: string } | null;
  onRefresh: (trace?: string) => Promise<void>;
  onLocaleSaved: (loc: ManagerLocale) => void;
  onThemePreview: (theme: "system" | "light" | "dark") => void;
  onManagerQuit: () => void;
}) {
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const tempStorage = normalizeTempStorage(data.temp_storage);

  const cfg = data.settings;
  const pluginMode = Boolean(data.plugin_mode);
  const [freshCheck, setFreshCheck] = useState<{
    result: UpdateCheckView;
    checkedAt: number;
  } | null>(null);
  const [legacyDir, setLegacyDir] = useState<{
    exists: boolean;
    path: string;
    bytes: number;
  } | null>(null);

  const [legacyLoaded, setLegacyLoaded] = useState(false);

  const refreshLegacyDir = async (options?: { silent?: boolean }) => {
    if (pluginMode) return;
    try {
      setLegacyDir(
        await api<{ exists: boolean; path: string; bytes: number }>(
          "/api/v1/storage/legacy",
          undefined,
          { silent: options?.silent },
        ),
      );
    } catch {
      setLegacyDir(null);
    } finally {
      setLegacyLoaded(true);
    }
  };

  useEffect(() => {
    if (!pluginMode) {
      void refreshLegacyDir({ silent: true });
    }
  }, [pluginMode]);

  const announceCheck = (res: UpdateCheckView) => {
    setFreshCheck({ result: res, checkedAt: Date.now() });
    feedbackStore.clearBanner("updates-check");
  };

  useEffect(() => {
    if (!trayUpdateCheck) return;
    if (trayUpdateCheck.error) {
      feedbackStore.reportError("updates-check", new Error(trayUpdateCheck.error), uiLang);
    } else if (trayUpdateCheck.result) {
      announceCheck(trayUpdateCheck.result);
    }
  }, [trayUpdateCheck]);

  // 外观与运行
  const [theme, setTheme] = useState<"system" | "light" | "dark">(themePreview ?? cfg.theme ?? "system");
  const displayedTheme = themePreview ?? theme;
  const [langChoice, setLangChoice] = useState<ManagerLocale>(locale);
  const [autoStart, setAutoStart] = useState(cfg.auto_start);
  const [idleMinutes, setIdleMinutes] = useState(cfg.idle_minutes ?? 30);
  const [maxRunning, setMaxRunning] = useState(cfg.max_running_deployments ?? 0);
  const [launchAtLogin, setLaunchAtLogin] = useState(Boolean(cfg.launch_at_login));
  const [screenshotHotkey, setScreenshotHotkey] = useState(cfg.screenshot_hotkey || "");
  const [mirrorsText, setMirrorsText] = useState((cfg.mirrors || []).join("\n"));
  const [allowedExtText, setAllowedExtText] = useState((cfg.allowed_extensions || []).join("\n"));

  // 翻译默认值
  const savedDefaultTargetLang = cfg.default_target_lang || "zh-CN";
  const [defaultTargetLang, setDefaultTargetLang] = useState(savedDefaultTargetLang);
  const [protectedTermsText, setProtectedTermsText] = useState((cfg.protected_terms ?? []).join("\n"));

  const lines = (text: string) =>
    text
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

  const syncedTranslateRef = useRef({
    defaultTargetLang: savedDefaultTargetLang,
    protectedTerms: lines((cfg.protected_terms ?? []).join("\n")).join("\n"),
  });
  const syncedPrefsRef = useRef({
    theme: cfg.theme ?? "system",
    locale,
    autoStart: cfg.auto_start,
    idleMinutes: cfg.idle_minutes ?? 30,
    maxRunning: cfg.max_running_deployments ?? 0,
    launchAtLogin: Boolean(cfg.launch_at_login),
    screenshotHotkey: (cfg.screenshot_hotkey || "").trim(),
    mirrors: lines((cfg.mirrors || []).join("\n")).join("\n"),
    allowedExt: lines((cfg.allowed_extensions || []).join("\n")).join("\n"),
  });

  useEffect(() => {
    const nextProtected = (cfg.protected_terms ?? []).join("\n");
    const nextProtectedNorm = lines(nextProtected).join("\n");
    const prev = syncedTranslateRef.current;
    const isClean =
      defaultTargetLang === prev.defaultTargetLang &&
      lines(protectedTermsText).join("\n") === prev.protectedTerms;
    if (isClean) {
      setDefaultTargetLang(savedDefaultTargetLang);
      setProtectedTermsText(nextProtected);
    }
    syncedTranslateRef.current = {
      defaultTargetLang: savedDefaultTargetLang,
      protectedTerms: nextProtectedNorm,
    };
  }, [savedDefaultTargetLang, (cfg.protected_terms ?? []).join("\n")]);

  useEffect(() => {
    const nextTheme = cfg.theme ?? "system";
    const nextAutoStart = cfg.auto_start;
    const nextIdle = cfg.idle_minutes ?? 30;
    const nextMaxRunning = cfg.max_running_deployments ?? 0;
    const nextLaunch = Boolean(cfg.launch_at_login);
    const nextHotkey = cfg.screenshot_hotkey || "";
    const nextMirrors = (cfg.mirrors || []).join("\n");
    const nextAllowedExt = (cfg.allowed_extensions || []).join("\n");
    const prev = syncedPrefsRef.current;
    const isClean =
      autoStart === prev.autoStart &&
      (Number(idleMinutes) || 0) === prev.idleMinutes &&
      (Number(maxRunning) || 0) === prev.maxRunning &&
      launchAtLogin === prev.launchAtLogin &&
      screenshotHotkey.trim() === prev.screenshotHotkey &&
      lines(mirrorsText).join("\n") === prev.mirrors &&
      lines(allowedExtText).join("\n") === prev.allowedExt;
    if (isClean) {
      if (!themePreview) setTheme(nextTheme);
      setLangChoice(locale);
      setAutoStart(nextAutoStart);
      setIdleMinutes(nextIdle);
      setMaxRunning(nextMaxRunning);
      setLaunchAtLogin(nextLaunch);
      setScreenshotHotkey(nextHotkey);
      setMirrorsText(nextMirrors);
      setAllowedExtText(nextAllowedExt);
    }
    syncedPrefsRef.current = {
      theme: nextTheme,
      locale,
      autoStart: nextAutoStart,
      idleMinutes: nextIdle,
      maxRunning: nextMaxRunning,
      launchAtLogin: nextLaunch,
      screenshotHotkey: nextHotkey.trim(),
      mirrors: lines(nextMirrors).join("\n"),
      allowedExt: lines(nextAllowedExt).join("\n"),
    };
  }, [
    cfg.theme,
    locale,
    cfg.auto_start,
    cfg.idle_minutes,
    cfg.max_running_deployments,
    cfg.launch_at_login,
    cfg.screenshot_hotkey,
    (cfg.mirrors || []).join("\n"),
    (cfg.allowed_extensions || []).join("\n"),
  ]);

  const updateOp = pickOperation(data.operations, { kind: "update" });
  const ocrOp = pickOperation(data.operations, { kind: "ocr_install" });
  const updateCard = selectUpdateCard({
    op: updateOp,
    check: freshCheck
      ? {
          available: freshCheck.result.available,
          version: freshCheck.result.available
            ? freshCheck.result.manifest?.version
            : freshCheck.result.current,
          checkedAt: freshCheck.checkedAt,
        }
      : null,
    currentVersion: data.version,
  });
  const updateRunning = updateCard.kind === "running";
  const updatePendingRestart = updateCard.kind === "pending_restart";
  const updateReleaseUrl = (data.update_release_url || "").trim();
  const cardOwnsPrimary =
    updatePendingRestart ||
    (updateCard.kind === "failed" &&
      (updateCard.nextAction === "retry" && updateCard.op.state === "failed" ||
        (updateCard.nextAction === "download_installer" && Boolean(updateReleaseUrl))));
  const ocrRunning = ocrOp?.state === "running";

  const handleCancelOperation = (op: OperationItem, scope: string) =>
    runTracked({ key: `op:cancel:${op.id}`, scope, lang: uiLang }, async () => {
      await api("/api/v1/tasks/cancel", { id: op.id });
      await onRefresh();
    });

  const handleCheckUpdate = () =>
    runTracked({ key: "updates:check", scope: "updates-check", lang: uiLang }, async () => {
      announceCheck(parseUpdateCheck(await api<unknown>("/api/v1/update/check", {})));
    });

  const handleInstallUpdate = async (force = false) => {
    if (updateRunning && !force) return;
    await runTracked({ key: "updates:install", scope: "updates-check", lang: uiLang }, async () => {
      try {
        feedbackStore.clearBanner("updates-check");
        if (isDesktopMode) {
          await nativeCommand("update", JSON.stringify({ force }));
        } else {
          await api("/api/v1/update/install", { force });
        }
        await onRefresh();
      } catch (err) {
        if (err instanceof ApiError && err.message === "active_requests_running") {
          const ok = await confirmAction({
            message: en
              ? "Translations are still running. Stop them and update now?"
              : "还有翻译请求正在进行，确定中断它们并立即更新吗？",
            danger: true,
            lang: uiLang,
          });
          if (ok) await handleInstallUpdate(true);
          return;
        }
        const resolved = resolveTaskTriggerError(err, uiLang);
        if (!resolved.cancelled) {
          feedbackStore.setBanner("updates-check", {
            tone: "error",
            message: resolved.message,
            detail: resolved.detail,
          });
        }
      }
    });
  };

  const handleRestartUpdate = async (force = false) => {
    await runTracked({ key: "updates:restart", scope: "updates-check", lang: uiLang }, async () => {
      try {
        feedbackStore.clearBanner("updates-check");
        await api("/api/v1/update/restart", force ? { force: true } : {});
        await onRefresh();
      } catch (err) {
        if (err instanceof ApiError && err.message === "active_requests_running") {
          const ok = await confirmAction({
            message: en
              ? "Translations are still running. Interrupt them and restart to finish updating?"
              : "还有翻译请求正在进行，确定中断它们并立即重启完成更新吗？",
            danger: true,
            confirmLabel: en ? "Restart now" : "立即重启",
            lang: uiLang,
          });
          if (ok) await handleRestartUpdate(true);
          return;
        }
        const resolved = resolveTaskTriggerError(err, uiLang);
        if (!resolved.cancelled) {
          feedbackStore.setBanner("updates-check", {
            tone: "error",
            message: resolved.message,
            detail: resolved.detail,
          });
        }
      }
    });
  };

  const handleInstallOcr = () =>
    runTracked({ key: "updates:ocr-dl", scope: "updates-storage", lang: uiLang }, async () => {
      try {
        feedbackStore.clearBanner("updates-storage");
        await api("/api/v1/ocr/install", { source: "settings" });
        await onRefresh();
      } catch (err) {
        const resolved = resolveTaskTriggerError(err, uiLang);
        if (!resolved.cancelled) {
          feedbackStore.setBanner("updates-storage", {
            tone: "error",
            message: resolved.message,
            detail: resolved.detail,
          });
        }
      }
    });

  const handleSaveTranslation = () =>
    runTracked({ key: "updates:save-translate", scope: "updates-translate", lang: uiLang }, async () => {
      await api("/api/v1/settings", {
        default_target_lang: defaultTargetLang,
        protected_terms: lines(protectedTermsText),
      });
      await onRefresh();
      toast(en ? "Translation defaults saved." : "翻译设置已保存。", "success", {
        dedupeKey: "settings:action",
      });
    });

  const handleSavePreferences = () =>
    runTracked({ key: "updates:save-prefs", scope: "updates-prefs", lang: uiLang }, () =>
      traceUiSave(async (trace) => {
        onThemePreview(displayedTheme);
        applyTheme(displayedTheme);
        await api(
          "/api/v1/settings",
          {
            theme: displayedTheme,
            language: langChoice,
            auto_start: autoStart,
            idle_minutes: Number(idleMinutes) || 0,
            max_running_deployments: Number(maxRunning) || 0,
            ...(pluginMode ? {} : { launch_at_login: launchAtLogin }),
            screenshot_hotkey: screenshotHotkey.trim(),
            mirrors: lines(mirrorsText),
            allowed_extensions: lines(allowedExtText),
          },
          { trace },
        );
        onLocaleSaved(langChoice);
        await onRefresh(trace);
        toast(en ? "Preferences saved." : "偏好已保存。", "success", {
          dedupeKey: "settings:action",
        });
      }),
    );

  const handleCleanupLegacyDir = async () => {
    if (!legacyDir?.exists) return;
    const ok = await confirmAction({
      title: en ? "Delete old mistral-gui data" : "删除旧版 mistral-gui 数据",
      message: en
        ? `Permanently delete ${legacyDir.path} (${formatBytes(legacyDir.bytes, uiLang)})? Current data is not affected.`
        : `永久删除 ${legacyDir.path}（${formatBytes(legacyDir.bytes, uiLang)}）？当前数据不受影响。`,
      danger: true,
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked({ key: "updates:cleanup-legacy", scope: "updates-storage", lang: uiLang }, async () => {
      await api("/api/v1/storage/legacy/cleanup", { confirm: true });
      await refreshLegacyDir();
      toast(en ? "Old data folder removed." : "旧版数据目录已删除。", "success", {
        dedupeKey: "settings:action",
      });
    });
  };

  const handleCleanupTemp = async () => {
    const ok = await confirmAction({
      message: en
        ? `Delete ${tempStorage.files} unfinished download file(s) (${formatBytes(tempStorage.bytes, uiLang)})? Installed models are not affected.`
        : `删除 ${tempStorage.files} 个未完成的下载文件（${formatBytes(tempStorage.bytes, uiLang)}）？已安装的模型不受影响。`,
      danger: true,
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked({ key: "updates:cleanup-temp", scope: "updates-storage", lang: uiLang }, async () => {
      await api("/api/v1/storage/cleanup", {});
      await onRefresh();
      toast(en ? "Unfinished downloads removed." : "未完成的下载已清理。", "success", {
        dedupeKey: "settings:action",
      });
    });
  };

  const handleQuitManager = async () => {
    const ok = await confirmAction({
      title: en ? "Quit mistral" : "退出 mistral",
      message: en
        ? "Stop all running models and quit mistral? Browser extensions and T3 PowerTools will fall back to their other engines."
        : "停止所有运行中的模型并退出 mistral？浏览器扩展和 T3 PowerTools 会改用它们的其它引擎。",
      danger: true,
      confirmLabel: en ? "Quit" : "退出",
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked({ key: "updates:quit", scope: "updates-danger", lang: uiLang }, async () => {
      if (isDesktopMode) {
        await nativeCommand("quit");
      } else {
        await api("/api/v1/manager/quit", {});
      }
      onManagerQuit();
    });
  };

  const handleResetUsage = async () => {
    const ok = await confirmAction({
      title: en ? "Reset usage counters?" : "清零用量统计？",
      message: en
        ? "Today's and cumulative cloud usage counters will be reset to 0."
        : "今日和累计的云端请求计数都会重置为 0。",
      danger: true,
      confirmLabel: en ? "Reset" : "清零",
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked({ key: "updates:reset-usage", scope: "updates-translate", lang: uiLang }, async () => {
      await api("/api/v1/usage/clear", {});
      await onRefresh();
      toast(en ? "Usage counters reset." : "用量计数已清零。", "info", {
        dedupeKey: "settings:action",
      });
    });
  };

  const targetLangOptions = sharedRules.targetLanguages.map((l) => ({
    value: l.code,
    label: en ? `${l.enLabel} (${l.code})` : `${l.zhLabel}（${l.code}）`,
  }));
  const usage = data.translation_store?.usage;
  const currentVersionLabel = formatVersionLabel(data.version);
  const availableLabel =
    updateCard.kind === "available"
      ? updateCard.version
      : freshCheck?.result.available
        ? formatVersionLabel(freshCheck.result.manifest?.version)
        : "";
  const updateNotes =
    updateCard.kind === "already_current"
      ? ""
      : (freshCheck?.result.manifest?.notes || freshCheck?.result.notes || "").trim();
  const readyLabel =
    updateCard.kind === "pending_restart" ? updateCard.version : "";

  const savedProtectedTerms = (cfg.protected_terms ?? []).join("\n");
  const translateDirty =
    defaultTargetLang !== (cfg.default_target_lang || "zh-CN") ||
    lines(protectedTermsText).join("\n") !== lines(savedProtectedTerms).join("\n");

  const savedMirrors = (cfg.mirrors || []).join("\n");
  const savedAllowedExt = (cfg.allowed_extensions || []).join("\n");
  const handleSelectTheme = async (next: "system" | "light" | "dark") => {
    const prev = displayedTheme;
    setTheme(next);
    onThemePreview(next);
    applyTheme(next);
    await runTracked({ key: "updates:theme", scope: "updates-prefs", lang: uiLang }, async () => {
      try {
        await api("/api/v1/settings", { theme: next });
        await onRefresh();
        toast(en ? "Theme updated." : "主题已保存。", "success", { dedupeKey: "settings:theme" });
      } catch (err) {
        setTheme(prev);
        onThemePreview(prev);
        applyTheme(prev);
        throw err;
      }
    });
  };

  const handleSelectLanguage = async (next: ManagerLocale) => {
    const prev = langChoice;
    if (next === prev) return;
    setLangChoice(next);
    await runTracked({ key: "updates:language", scope: "updates-prefs", lang: toUiLang(next) }, async () => {
      try {
        await api("/api/v1/settings", { language: next });
        onLocaleSaved(next);
        await onRefresh();
        toast(
          next === "en-US" ? "Language updated." : "界面语言已保存。",
          "success",
          { dedupeKey: "settings:language" },
        );
      } catch (err) {
        setLangChoice(prev);
        throw err;
      }
    });
  };

  const prefsDirty =
    autoStart !== cfg.auto_start ||
    (Number(idleMinutes) || 0) !== (cfg.idle_minutes ?? 30) ||
    (Number(maxRunning) || 0) !== (cfg.max_running_deployments ?? 0) ||
    launchAtLogin !== Boolean(cfg.launch_at_login) ||
    screenshotHotkey.trim() !== (cfg.screenshot_hotkey || "").trim() ||
    lines(mirrorsText).join("\n") !== lines(savedMirrors).join("\n") ||
    lines(allowedExtText).join("\n") !== lines(savedAllowedExt).join("\n");

  return (
    <section class="panel mg-section">
      <PageHeader
        title={t(locale, "navSettings")}
        meta={
          <>
            <Tag>{currentVersionLabel}</Tag>
            <span>{data.platform}</span>
            {updatePendingRestart ? (
              <StatusDot tone="warn">
                {en
                  ? `${readyLabel || "Update"} ready to restart`
                  : `${readyLabel ? `${readyLabel} ` : ""}更新已就绪`}
              </StatusDot>
            ) : availableLabel ? (
              <StatusDot tone="info">
                {en ? `${availableLabel} available` : `可更新到 ${availableLabel}`}
              </StatusDot>
            ) : null}
          </>
        }
      />

      <FeedbackBanner scope="updates-check" lang={uiLang} />

      <SettingGroup
        title={en ? "Software update" : "软件更新"}
        description={
          updatePendingRestart
            ? en
              ? `Version ${readyLabel || "new"} is downloaded and verified. Restart to finish updating.`
              : `新版本${readyLabel ? ` ${readyLabel}` : ""} 已下载并校验完毕，重启后完成更新。`
            : availableLabel
              ? en
                ? `Current ${currentVersionLabel} · New version ${availableLabel} available`
                : `当前版本 ${currentVersionLabel} · 发现新版本 ${availableLabel}`
              : en
                ? `Current version ${currentVersionLabel}`
                : `当前版本 ${currentVersionLabel}`
        }
        actions={
          <>
            <Button
              size="sm"
              variant={
                availableLabel || cardOwnsPrimary || updateRunning
                  ? "secondary"
                  : "primary"
              }
              icon={<IconRefresh size={14} />}
              disabled={updateRunning}
              busy={store.isBusy("updates:check")}
              onClick={handleCheckUpdate}
            >
              {en ? "Check for updates" : "检查更新"}
            </Button>
            {availableLabel && !updatePendingRestart ? (
              <Button
                size="sm"
                variant={updateRunning || cardOwnsPrimary ? "secondary" : "primary"}
                icon={<IconDownload size={14} />}
                disabled={updateRunning}
                busy={store.isBusy("updates:install")}
                onClick={() => void handleInstallUpdate(false)}
              >
                {updateRunning
                  ? en
                    ? "Updating…"
                    : "正在更新…"
                  : en
                    ? `Update to ${availableLabel}`
                    : `立即更新到 ${availableLabel}`}
              </Button>
            ) : null}
          </>
        }
        padded={Boolean(updateNotes || updateCard.kind === "running" || updateCard.kind === "pending_restart" || updateCard.kind === "failed" || updateCard.kind === "completed" || updateCard.kind === "already_current")}
      >
        {updateNotes ? (
          <div class="mg-update-notes">
            <div class="mg-update-notes-title">
              {en ? "Release notes" : "更新说明"}
            </div>
            <pre class="mg-update-notes-body">{updateNotes}</pre>
          </div>
        ) : null}
        {updateCard.kind === "already_current" ? (
          <p
            class="hint"
            data-state="already_current"
            style={{ margin: updateNotes ? "12px 0 0" : 0 }}
          >
            {en
              ? `You're on the latest version${updateCard.version ? ` (${updateCard.version})` : ""}`
              : `已是最新版本${updateCard.version ? ` ${updateCard.version}` : ""}`}
          </p>
        ) : updateCard.kind === "running" ? (
          <div style={{ marginTop: updateNotes ? "12px" : 0 }}>
            <OperationProgress
              op={updateCard.op}
              kindLabel={formatOperationKind("update", uiLang)}
              hideHeader
              lang={uiLang}
              busyCancel={store.isBusy(`op:cancel:${updateCard.op.id}`)}
              onCancel={() => void handleCancelOperation(updateCard.op, "updates-check")}
            />
          </div>
        ) : updateCard.kind === "pending_restart" ? (
          <div style={{ marginTop: updateNotes ? "12px" : 0 }}>
            <OperationProgress
              op={updateCard.op}
              kindLabel={formatOperationKind("update", uiLang)}
              lang={uiLang}
              busyRetry={store.isBusy("updates:restart")}
              onRestart={() => void handleRestartUpdate(false)}
              restartLabel={
                en ? "Restart to finish update" : "立即重启以完成更新"
              }
            />
          </div>
        ) : updateCard.kind === "failed" ? (
          <div style={{ marginTop: updateNotes ? "12px" : 0 }}>
            <OperationProgress
              op={updateCard.op}
              kindLabel={formatOperationKind("update", uiLang)}
              lang={uiLang}
              busyRetry={
                store.isBusy("updates:install") ||
                store.isBusy("updates:restart")
              }
              onRetry={
                updateCard.retryable
                  ? () => void handleInstallUpdate(false)
                  : undefined
              }
              action={
                updateCard.nextAction === "download_installer" && updateReleaseUrl ? (
                  <Button
                    size="sm"
                    variant="primary"
                    icon={<IconDownload size={13} />}
                    onClick={() => window.open(updateReleaseUrl, "_blank", "noopener,noreferrer")}
                  >
                    {en ? "Download installer" : "下载安装包"}
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : updateCard.kind === "completed" ? (
          <OperationProgress
            op={updateCard.op}
            kindLabel={formatOperationKind("update", uiLang)}
            compact
            hideHeader
            lang={uiLang}
            successDetail={
              en ? "Update completed." : "更新已完成。"
            }
          />
        ) : null}
      </SettingGroup>

      <FeedbackBanner scope="updates-translate" lang={uiLang} />
      <SettingGroup
        title={en ? "Translation" : "翻译"}
        description={
          en
            ? "Shared by the desktop app, browser extensions and T3 PowerTools. Routes and cloud channels are on the Channels page."
            : "桌面端、浏览器扩展和 T3 PowerTools 共用。路由顺序与云端渠道在「渠道」页设置。"
        }
        actions={
          <Button
            size="sm"
            variant={translateDirty ? "primary" : "secondary"}
            disabled={!translateDirty}
            title={
              !translateDirty
                ? en
                  ? "No unsaved changes"
                  : "暂无未保存的改动"
                : undefined
            }
            busy={store.isBusy("updates:save-translate")}
            onClick={handleSaveTranslation}
          >
            {en ? "Save" : "保存"}
          </Button>
        }
      >
        <SettingRow title={en ? "Default target language" : "默认目标语言"} controlWidth="wide">
          <Select value={defaultTargetLang} options={targetLangOptions} onValueChange={setDefaultTargetLang} />
        </SettingRow>
        <SettingRow
          title={en ? "Terms kept as-is" : "保留原文的术语"}
          description={
            en
              ? "One per line. Added on top of the built-in developer terms and code identifiers."
              : "每行一个，在内置的开发术语和代码标识符之外追加。"
          }
          vertical
        >
          <Textarea rows={3} placeholder="Qingyi" value={protectedTermsText} onValueInput={setProtectedTermsText} />
        </SettingRow>
        <SettingRow
          title={en ? "Cloud usage" : "云端用量统计"}
          description={
            usage
              ? en
                ? `Today ${formatCount(usage.today_cloud_requests, en)} (${formatCount(usage.today_cloud_tokens, en)} tokens) · ${formatCount(usage.total_cloud_requests, en)} total`
                : `今日 ${formatCount(usage.today_cloud_requests, en)} 次（${formatCount(usage.today_cloud_tokens, en)} Token）· 累计 ${formatCount(usage.total_cloud_requests, en)} 次`
              : en
                ? "Unknown"
                : "未知"
          }
        >
          <Button size="sm" variant="ghost" busy={store.isBusy("updates:reset-usage")} onClick={() => void handleResetUsage()}>
            {en ? "Reset counters" : "计数清零"}
          </Button>
        </SettingRow>
      </SettingGroup>

      <GlossarySection
        targetLang={savedDefaultTargetLang}
        operations={data.operations}
        uiLang={uiLang}
        active={active}
        onRefreshStatus={onRefresh}
      />

      <FeedbackBanner scope="updates-prefs" lang={uiLang} />
      <SettingGroup
        title={en ? "Appearance & runtime" : "外观与运行"}
        actions={
          <Button
            variant={prefsDirty ? "primary" : "secondary"}
            size="sm"
            disabled={!prefsDirty}
            title={
              !prefsDirty
                ? en
                  ? "No unsaved changes"
                  : "暂无未保存的改动"
                : undefined
            }
            busy={store.isBusy("updates:save-prefs")}
            onClick={handleSavePreferences}
          >
            {en ? "Save" : "保存"}
          </Button>
        }
      >
        <SettingRow title={en ? "Theme" : "主题"}>
          <SegmentedControl
            value={displayedTheme}
            ariaLabel={en ? "Theme" : "主题"}
            onChange={(next) => void handleSelectTheme(next)}
            options={[
              { value: "system", label: en ? "System" : "跟随系统" },
              { value: "light", label: en ? "Light" : "浅色" },
              { value: "dark", label: en ? "Dark" : "深色" },
            ]}
          />
        </SettingRow>
        <SettingRow title={en ? "Language" : "界面语言"}>
          <SegmentedControl
            value={langChoice}
            ariaLabel={en ? "Language" : "界面语言"}
            onChange={(next) => void handleSelectLanguage(next)}
            options={[
              { value: "zh-CN", label: "简体中文" },
              { value: "en-US", label: "English" },
            ]}
          />
        </SettingRow>
        <SettingRow title={en ? "Screenshot shortcut" : "截图翻译快捷键"} controlWidth="medium">
          <TextInput placeholder="Alt+Shift+A" value={screenshotHotkey} onValueInput={setScreenshotHotkey} />
        </SettingRow>
        <SettingRow
          title={en ? "Stop idle models after" : "模型空闲多久后自动停止"}
          description={en ? "Frees memory. 0 keeps the model loaded." : "停止后释放内存和显存；0 表示一直保持加载。"}
          controlWidth="narrow"
        >
          <NumberStepper
            en={en}
            name={en ? "Idle auto-stop" : "空闲自动停止"}
            unit={en ? "min" : "分钟"}
            min={0}
            max={1440}
            value={idleMinutes}
            onValueInput={(v) => setIdleMinutes(Number(v) || 0)}
          />
        </SettingRow>
        <SettingRow
          title={en ? "Running deployments at most" : "同时运行的实例上限"}
          description={en ? "0 decides from available memory." : "0 表示按可用内存自动决定。"}
          controlWidth="narrow"
        >
          <NumberStepper
            en={en}
            name={en ? "Max running deployments" : "同时运行的实例上限"}
            min={0}
            max={32}
            value={maxRunning}
            onValueInput={(v) => setMaxRunning(Number(v) || 0)}
          />
        </SettingRow>
        <SettingRow title={en ? "Start the default model on demand" : "有请求时自动启动默认模型"}>
          <Switch checked={autoStart} onChange={setAutoStart} />
        </SettingRow>
        {!pluginMode ? (
          <SettingRow title={en ? "Start in the tray at login" : "开机后在托盘中静默启动"}>
            <Switch checked={launchAtLogin} onChange={setLaunchAtLogin} />
          </SettingRow>
        ) : null}
        <SettingRow
          title={en ? "Download mirrors" : "下载镜像"}
          description={en ? "One HTTPS prefix per line, tried in order." : "每行一个 HTTPS 前缀，按顺序尝试。"}
          vertical
        >
          <Textarea rows={2} placeholder="https://hf-mirror.com/" value={mirrorsText} onValueInput={setMirrorsText} />
        </SettingRow>
        <SettingRow
          title={en ? "Extra allowed extension IDs" : "额外允许的浏览器扩展 ID"}
          description={en ? "One per line. Only needed for self-built extensions." : "每行一个，仅自己构建的扩展需要填写。"}
          vertical
        >
          <Textarea
            rows={2}
            placeholder="epficbaecbjclndbkkkdoliihpnbdejm"
            value={allowedExtText}
            onValueInput={setAllowedExtText}
          />
        </SettingRow>
      </SettingGroup>

      <FeedbackBanner scope="updates-storage" lang={uiLang} />
      <SettingGroup
        title={en ? "Storage & components" : "存储与组件"}
        description={en ? "Translation cache is managed on the Cache page." : "翻译缓存在「缓存」页管理。"}
      >
        <div class="mg-setting-row-block">
          <SettingRow
            title={en ? "Local OCR engine" : "本地 OCR 引擎"}
            description={
              data.ocr.installed
                ? en
                  ? `${data.ocr.engine} · ${formatBytes(data.ocr.disk_bytes, uiLang)}`
                  : `${data.ocr.engine} · 占用 ${formatBytes(data.ocr.disk_bytes, uiLang)}`
                : en
                  ? `Needed for image and screenshot translation. Download size: ${formatOcrSizeLabel(data.ocr.download_bytes, uiLang, formatBytes, { estimated: data.ocr.download_bytes_estimated ?? true })}.`
                  : `图片和截图翻译需要它，下载体积${formatOcrSizeLabel(data.ocr.download_bytes, uiLang, formatBytes, { estimated: data.ocr.download_bytes_estimated ?? true })}。`
            }
          >
            {data.ocr.installed ? (
              <>
                <StatusDot tone={data.ocr.running ? "ok" : "off"}>
                  {data.ocr.running
                    ? en
                      ? "Installed · Warm"
                      : "已安装 · 已就绪"
                    : en
                      ? "Installed · Idle"
                      : "已安装 · 空闲"}
                </StatusDot>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<IconTrash size={14} />}
                  disabled={ocrRunning}
                  busy={store.isBusy("updates:ocr-del")}
                  onClick={async () => {
                    const ok = await confirmAction({
                      message: en ? "Remove the local OCR engine?" : "移除本地 OCR 引擎？",
                      danger: true,
                      lang: uiLang,
                    });
                    if (!ok) return;
                    await runTracked({ key: "updates:ocr-del", scope: "updates-storage", lang: uiLang }, async () => {
                      await api("/api/v1/ocr/delete", {});
                      await onRefresh();
                    });
                  }}
                >
                  {en ? "Remove" : "移除"}
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                icon={<IconDownload size={14} />}
                disabled={ocrRunning}
                busy={store.isBusy("updates:ocr-dl")}
                onClick={() => void handleInstallOcr()}
              >
                {ocrRunning
                  ? en
                    ? "Installing…"
                    : "安装中…"
                  : en
                    ? "Install"
                    : "安装"}
              </Button>
            )}
          </SettingRow>
          {ocrOp &&
          (ocrOp.state === "running" ||
            (!data.ocr.installed &&
              (ocrOp.state === "failed" ||
                ocrOp.state === "interrupted" ||
                ocrOp.state === "cancelled"))) ? (
            <div class="mg-setting-row-progress">
              <OperationProgress
                op={ocrOp}
                kindLabel={formatOperationKind("ocr_install", uiLang)}
                compact
                hideHeader
                lang={uiLang}
                busyCancel={store.isBusy(`op:cancel:${ocrOp.id}`)}
                busyRetry={store.isBusy("updates:ocr-dl")}
                onCancel={
                  ocrOp.state === "running"
                    ? () => void handleCancelOperation(ocrOp, "updates-storage")
                    : undefined
                }
                onRetry={
                  !data.ocr.installed &&
                  (ocrOp.state === "failed" ||
                    ocrOp.state === "interrupted" ||
                    ocrOp.state === "cancelled")
                    ? () => void handleInstallOcr()
                    : undefined
                }
              />
            </div>
          ) : null}
        </div>
        <SettingRow
          title={en ? "Unfinished downloads" : "未完成的下载"}
          description={
            tempStorage.files
              ? en
                ? `${tempStorage.files} file(s) · ${formatBytes(tempStorage.bytes, uiLang)}`
                : `${tempStorage.files} 个文件 · ${formatBytes(tempStorage.bytes, uiLang)}`
              : en
                ? "Nothing to clean."
                : "没有需要清理的文件。"
          }
        >
          <Button
            size="sm"
            variant="ghost"
            disabled={tempStorage.files === 0}
            busy={store.isBusy("updates:cleanup-temp")}
            onClick={() => void handleCleanupTemp()}
          >
            {en ? "Clean up" : "清理"}
          </Button>
        </SettingRow>
        {!pluginMode ? (
          <SettingRow
            title={en ? "Old mistral-gui data" : "旧版 mistral-gui 数据"}
            description={
              !legacyLoaded
                ? en
                  ? "Checking for legacy data directory…"
                  : "正在检查旧版数据目录…"
                : legacyDir?.exists
                  ? `${legacyDir.path} · ${formatBytes(legacyDir.bytes, uiLang)}`
                  : en
                    ? "No legacy data directory found."
                    : "未发现旧版数据目录。"
            }
          >
            {legacyDir?.exists ? (
              <Button
                size="sm"
                variant="ghost"
                icon={<IconTrash size={14} />}
                busy={store.isBusy("updates:cleanup-legacy")}
                onClick={() => void handleCleanupLegacyDir()}
              >
                {en ? "Delete" : "删除"}
              </Button>
            ) : null}
          </SettingRow>
        ) : null}
      </SettingGroup>

      <FeedbackBanner scope="updates-danger" lang={uiLang} />
      <SettingGroup title={en ? "Quit" : "退出"}>
        <SettingRow
          title={en ? "Quit mistral" : "退出 mistral"}
          description={
            en
              ? "Stops every model. Closing the window only hides it to the tray."
              : "会停止所有模型。关闭窗口只是隐藏到托盘。"
          }
        >
          <Button variant="danger" size="sm" busy={store.isBusy("updates:quit")} onClick={() => void handleQuitManager()}>
            {en ? "Quit" : "退出"}
          </Button>
        </SettingRow>
      </SettingGroup>
    </section>
  );
}
