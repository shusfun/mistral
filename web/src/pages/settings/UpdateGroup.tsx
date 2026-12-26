import {
  Badge,
  Button,
  IconDownload,
  IconRefresh,
  SettingGroup,
  SettingRow,
  confirmAction,
  runTracked,
  useFeedbackStore,
} from "@shared/design-system";
import { ApiError, api, isDesktopMode, nativeCommand } from "../../api";
import { OperationProgress } from "../../components/OperationProgress";
import { formatRelative, formatRelativeTitle } from "../../format";
import { toUiLang, type ManagerLocale } from "../../i18n";
import { resolveTaskTriggerError, type selectUpdateCard } from "../../long-task";

type UpdateCardState = ReturnType<typeof selectUpdateCard>;
import { formatOperationKind } from "../../operation-labels";
import type { OperationItem, StatusResponse } from "../../types";
import { formatVersionLabel, parseUpdateCheck, type UpdateCheckView } from "../../update-check";
import { FaultBanner } from "../../ui/fault-banner";
import { deriveUpdateGroupActions, formatLastCheckText, type SettingsItemId } from "./model";

export function UpdateGroup({
  data,
  locale,
  visibleItems,
  updateOp,
  updateCard,
  freshCheck,
  updateError,
  onSetUpdateError,
  onAnnounceCheck,
  onRefresh,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
  visibleItems: ReadonlySet<SettingsItemId>;
  updateOp: OperationItem | undefined;
  updateCard: UpdateCardState;
  freshCheck: { result: UpdateCheckView; checkedAt: number } | null;
  updateError: { message: string; detail?: string } | null;
  onSetUpdateError: (err: { message: string; detail?: string } | null) => void;
  onAnnounceCheck: (res: UpdateCheckView) => void;
  onRefresh: (trace?: string) => Promise<void>;
}) {
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const pluginMode = Boolean(data.plugin_mode);

  const currentVersionLabel = formatVersionLabel(data.version) || (en ? "Unknown" : "未知");
  const updateRunning = updateCard.kind === "running";
  const updatePendingRestart = updateCard.kind === "pending_restart";
  const updateReleaseUrl = (data.update_release_url || "").trim();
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
  const updateActions = deriveUpdateGroupActions({
    pluginMode,
    hasAvailableUpdate: Boolean(availableLabel),
    updatePendingRestart,
    en,
  });

  const handleCancelOperation = (op: OperationItem) =>
    runTracked({ key: `op:cancel:${op.id}`, scope: "updates-check", lang: uiLang }, async () => {
      onSetUpdateError(null);
      await api("/api/v1/tasks/cancel", { id: op.id });
      await onRefresh();
    });

  const handleCheckUpdate = () =>
    runTracked({ key: "updates:check", scope: "updates-check", lang: uiLang }, async () => {
      try {
        onSetUpdateError(null);
        onAnnounceCheck(parseUpdateCheck(await api<unknown>("/api/v1/update/check", {})));
      } catch (err) {
        const resolved = resolveTaskTriggerError(err, uiLang);
        if (!resolved.cancelled) {
          onSetUpdateError({ message: resolved.message, detail: resolved.detail });
        }
      }
    });

  const handleInstallUpdate = async (force = false) => {
    if (updateRunning && !force) return;
    await runTracked({ key: "updates:install", scope: "updates-check", lang: uiLang }, async () => {
      try {
        onSetUpdateError(null);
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
          onSetUpdateError({ message: resolved.message, detail: resolved.detail });
        }
      }
    });
  };

  const handleRestartUpdate = async (force = false) => {
    await runTracked({ key: "updates:restart", scope: "updates-check", lang: uiLang }, async () => {
      try {
        onSetUpdateError(null);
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
          onSetUpdateError({ message: resolved.message, detail: resolved.detail });
        }
      }
    });
  };

  const updateResult = data.update_result as
    | { last_checked_at?: unknown; last_checked_version?: unknown }
    | undefined;
  const persistedCheckedAtRaw =
    typeof updateResult?.last_checked_at === "string" ? updateResult.last_checked_at.trim() : "";
  const persistedCheckedAtParsed = persistedCheckedAtRaw ? Date.parse(persistedCheckedAtRaw) : Number.NaN;
  const persistedCheckedAt = Number.isFinite(persistedCheckedAtParsed)
    ? persistedCheckedAtParsed
    : null;
  const persistedCheckedVersion =
    typeof updateResult?.last_checked_version === "string"
      ? formatVersionLabel(updateResult.last_checked_version)
      : "";
  const lastCheckedTs =
    freshCheck?.checkedAt ??
    persistedCheckedAt ??
    (updateOp?.updated_at ? Date.parse(updateOp.updated_at) : null);
  const lastStatus =
    updateCard.kind === "none"
      ? freshCheck
        ? freshCheck.result.available
          ? "available"
          : "already_current"
        : persistedCheckedAt !== null
          ? "checked"
          : "never"
      : updateCard.kind;
  const lastCheckVersion =
    updateCard.kind === "pending_restart"
      ? updateCard.version
      : availableLabel || persistedCheckedVersion || undefined;
  const lastCheckView = formatLastCheckText(
    {
      checkedAt: lastCheckedTs !== null && Number.isFinite(lastCheckedTs) ? lastCheckedTs : null,
      status: lastStatus,
      version: lastCheckVersion,
    },
    uiLang,
    formatRelative,
    formatRelativeTitle,
  );

  return (
    <SettingGroup
      title={en ? "Updates" : "更新"}
      actions={
        updateActions.managedLabel ? (
          <Badge tone="neutral">{updateActions.managedLabel}</Badge>
        ) : (
          <div class="st-update-actions">
            {updateActions.showInstallButton ? (
              <Button
                size="sm"
                variant="secondary"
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
            {updateActions.showCheckButton ? (
              <Button
                size="sm"
                variant="secondary"
                icon={<IconRefresh size={14} />}
                disabled={updateRunning}
                busy={store.isBusy("updates:check")}
                onClick={() => void handleCheckUpdate()}
              >
                {en ? "Check for updates" : "检查更新"}
              </Button>
            ) : null}
          </div>
        )
      }
    >
      {updateError ? (
        <div class="st-row-block-pad">
          <FaultBanner reason={updateError.message} impact={updateError.detail} />
        </div>
      ) : null}

      {visibleItems.has("current_version") ? (
        <SettingRow title={en ? "Current version" : "当前版本"}>
          <span class="st-inline-meta">{currentVersionLabel}</span>
        </SettingRow>
      ) : null}

      {visibleItems.has("last_update_check") ? (
        <SettingRow title={en ? "Last checked" : "上次检查"}>
          <span
            class="st-inline-meta"
            data-state={updateCard.kind}
            title={lastCheckView.title}
          >
            {lastCheckView.text}
          </span>
        </SettingRow>
      ) : null}

      {updateNotes ? (
        <div class="st-row-block-pad">
          <div class="mg-update-notes">
            <div class="mg-update-notes-title">
              {en ? "Release notes" : "更新说明"}
            </div>
            <pre class="mg-update-notes-body">{updateNotes}</pre>
          </div>
        </div>
      ) : null}

      {updateCard.kind === "running" ? (
        <div class="st-row-block-pad">
          <OperationProgress
            op={updateCard.op}
            kindLabel={formatOperationKind("update", uiLang)}
            hideHeader
            lang={uiLang}
            busyCancel={store.isBusy(`op:cancel:${updateCard.op.id}`)}
            onCancel={() => void handleCancelOperation(updateCard.op)}
          />
        </div>
      ) : updateCard.kind === "pending_restart" ? (
        <div class="st-row-block-pad">
          <OperationProgress
            op={updateCard.op}
            kindLabel={formatOperationKind("update", uiLang)}
            lang={uiLang}
            busyRetry={store.isBusy("updates:restart")}
            onRestart={pluginMode ? undefined : () => void handleRestartUpdate(false)}
            restartLabel={
              en ? "Restart to finish update" : "立即重启以完成更新"
            }
          />
        </div>
      ) : updateCard.kind === "failed" ? (
        <div class="st-row-block-pad">
          <OperationProgress
            op={updateCard.op}
            kindLabel={formatOperationKind("update", uiLang)}
            lang={uiLang}
            busyRetry={
              store.isBusy("updates:install") ||
              store.isBusy("updates:restart")
            }
            onRetry={
              !pluginMode && updateCard.retryable
                ? () => void handleInstallUpdate(false)
                : undefined
            }
            action={
              updateCard.nextAction === "download_installer" && updateReleaseUrl ? (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<IconDownload size={13} />}
                  onClick={() =>
                    window.open(updateReleaseUrl, "_blank", "noopener,noreferrer")
                  }
                >
                  {en ? "Download installer" : "下载安装包"}
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : updateCard.kind === "completed" ? (
        <div class="st-row-block-pad">
          <OperationProgress
            op={updateCard.op}
            kindLabel={formatOperationKind("update", uiLang)}
            compact
            hideHeader
            lang={uiLang}
            successDetail={en ? "Update completed." : "更新已完成。"}
          />
        </div>
      ) : null}
    </SettingGroup>
  );
}
