import { useCallback, useEffect, useState } from "preact/hooks";
import {
  Button,
  IconDownload,
  IconTrash,
  SettingGroup,
  SettingRow,
  confirmAction,
  resolveError,
  runTracked,
  useFeedbackStore,
} from "@shared/design-system";
import { api } from "../../api";
import { OperationProgress } from "../../components/OperationProgress";
import { formatBytes } from "../../format";
import { toUiLang, type ManagerLocale } from "../../i18n";
import { normalizeTempStorage, resolveTaskTriggerError } from "../../long-task";
import { formatOperationKind, pickOperation } from "../../operation-labels";
import { formatOcrSizeLabel } from "../../translate-input";
import type { OperationItem, StatusResponse } from "../../types";
import { FaultBanner } from "../../ui/fault-banner";
import { SavedHint } from "../../ui/saved-hint";
import { StatusText } from "../../ui/status-text";
import {
  deriveLegacyDirView,
  type LegacyDirState,
  type SettingsItemId,
} from "./model";
import { useFieldSave } from "./useSettingSave";

export function StorageGroup({
  data,
  locale,
  visibleItems,
  onRefresh,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
  visibleItems: ReadonlySet<SettingsItemId>;
  onRefresh: (trace?: string) => Promise<void>;
}) {
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const pluginMode = Boolean(data.plugin_mode);
  const tempStorage = normalizeTempStorage(data.temp_storage);

  const [legacyState, setLegacyState] = useState<LegacyDirState>({ status: "checking" });
  const [storageError, setStorageError] = useState<{ message: string; detail?: string } | null>(null);

  const tempSave = useFieldSave(uiLang);
  const legacySave = useFieldSave(uiLang);

  const refreshLegacyDir = useCallback(async () => {
    if (pluginMode) return;
    setLegacyState({ status: "checking" });
    try {
      const resp = await api<{ exists: boolean; path: string; bytes: number }>(
        "/api/v1/storage/legacy",
        undefined,
        { silent: true },
      );
      if (resp && resp.exists) {
        setLegacyState({ status: "exists", path: resp.path, bytes: resp.bytes });
      } else if (resp && resp.exists === false) {
        setLegacyState({ status: "not_found" });
      } else {
        setLegacyState({ status: "error" });
      }
    } catch (err) {
      setLegacyState({
        status: "error",
        message: resolveError(err, uiLang).message,
      });
    }
  }, [pluginMode, uiLang]);

  useEffect(() => {
    if (!pluginMode) {
      void refreshLegacyDir();
    }
  }, [pluginMode, refreshLegacyDir]);

  const ocrOp = pickOperation(data.operations, { kind: "ocr_install" });
  const ocrRunning = ocrOp?.state === "running";

  const handleCancelOperation = (op: OperationItem) =>
    runTracked({ key: `op:cancel:${op.id}`, scope: "updates-storage", lang: uiLang }, async () => {
      setStorageError(null);
      await api("/api/v1/tasks/cancel", { id: op.id });
      await onRefresh();
    });

  const handleInstallOcr = () =>
    runTracked({ key: "updates:ocr-dl", scope: "updates-storage", lang: uiLang }, async () => {
      try {
        setStorageError(null);
        await api("/api/v1/ocr/install", { source: "settings" });
        await onRefresh();
      } catch (err) {
        const resolved = resolveTaskTriggerError(err, uiLang);
        if (!resolved.cancelled) {
          setStorageError({ message: resolved.message, detail: resolved.detail });
        }
      }
    });

  const handleRemoveOcr = async () => {
    const ok = await confirmAction({
      message: en ? "Remove the local OCR engine?" : "移除本地 OCR 引擎？",
      danger: true,
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked({ key: "updates:ocr-del", scope: "updates-storage", lang: uiLang }, async () => {
      try {
        setStorageError(null);
        await api("/api/v1/ocr/delete", {});
        await onRefresh();
      } catch (err) {
        const resolved = resolveError(err, uiLang);
        setStorageError({ message: resolved.message });
      }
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
    setStorageError(null);
    await tempSave.run(async () => {
      await api("/api/v1/storage/cleanup", {});
      await onRefresh();
    });
  };

  const handleCleanupLegacyDir = async () => {
    if (legacyState.status !== "exists") return;
    const ok = await confirmAction({
      title: en ? "Delete old mistral-gui data" : "删除旧版 mistral-gui 数据",
      message: en
        ? `Permanently delete ${legacyState.path} (${formatBytes(legacyState.bytes, uiLang)})? Current data is not affected.`
        : `永久删除 ${legacyState.path}（${formatBytes(legacyState.bytes, uiLang)}）？当前数据不受影响。`,
      danger: true,
      lang: uiLang,
    });
    if (!ok) return;
    setStorageError(null);
    await legacySave.run(async () => {
      await api("/api/v1/storage/legacy/cleanup", { confirm: true });
      await refreshLegacyDir();
    });
  };

  const legacyView = deriveLegacyDirView(legacyState, uiLang, formatBytes);
  const ocrSizeLabel = formatOcrSizeLabel(
    data.ocr.download_bytes,
    uiLang,
    formatBytes,
    { estimated: data.ocr.download_bytes_estimated ?? true },
  );

  return (
    <SettingGroup
      title={en ? "Storage & components" : "存储与组件"}
      description={
        en
          ? "Translation cache is managed on the Cache page."
          : "翻译缓存在「缓存」页管理。"
      }
    >
      {storageError ? (
        <div class="st-row-block-pad">
          <FaultBanner reason={storageError.message} impact={storageError.detail} />
        </div>
      ) : null}

      {visibleItems.has("ocr_engine") ? (
        <div class="mg-setting-row-block">
          <SettingRow
            title={en ? "Local OCR engine" : "本地 OCR 引擎"}
            description={
              data.ocr.installed
                ? en
                  ? `${data.ocr.engine} · ${formatBytes(data.ocr.disk_bytes, uiLang)}`
                  : `${data.ocr.engine} · 占用 ${formatBytes(data.ocr.disk_bytes, uiLang)}`
                : en
                  ? `Needed for image and screenshot translation. Download size: ${ocrSizeLabel}.`
                  : `图片和截图翻译需要它，下载体积${ocrSizeLabel}。`
            }
          >
            {data.ocr.installed ? (
              <div class="st-row-control-wrap">
                <StatusText
                  state={data.ocr.running ? "ok" : "off"}
                  label={
                    data.ocr.running
                      ? en
                        ? "Installed · Warm"
                        : "已安装 · 已就绪"
                      : en
                        ? "Installed · Idle"
                        : "已安装 · 空闲"
                  }
                  lang={uiLang}
                />
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<IconTrash size={14} />}
                  disabled={ocrRunning}
                  busy={store.isBusy("updates:ocr-del")}
                  onClick={() => void handleRemoveOcr()}
                >
                  {en ? "Remove" : "移除"}
                </Button>
              </div>
            ) : (
              <Button
                size="sm"
                variant="secondary"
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
                    ? () => void handleCancelOperation(ocrOp)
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
      ) : null}

      {visibleItems.has("unfinished_downloads") ? (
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
          error={tempSave.error}
        >
          <div class="st-row-control-wrap">
            <SavedHint token={tempSave.hintToken} lang={uiLang} />
            <Button
              size="sm"
              variant="ghost"
              disabled={tempStorage.files === 0 || tempSave.saving}
              busy={tempSave.saving}
              onClick={() => void handleCleanupTemp()}
            >
              {en ? "Clean up" : "清理"}
            </Button>
          </div>
        </SettingRow>
      ) : null}

      {!pluginMode && visibleItems.has("legacy_data") ? (
        <SettingRow
          title={en ? "Old mistral-gui data" : "旧版数据"}
          description={legacyView.status === "error" ? undefined : legacyView.text}
          error={legacySave.error}
        >
          <div class="st-row-control-wrap">
            <SavedHint token={legacySave.hintToken} lang={uiLang} />
            {legacyView.canRetry ? (
              <div class="st-legacy-error">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void refreshLegacyDir()}
                >
                  {legacyView.text}
                </Button>
              </div>
            ) : legacyView.canDelete ? (
              <Button
                size="sm"
                variant="ghost"
                icon={<IconTrash size={14} />}
                busy={legacySave.saving}
                onClick={() => void handleCleanupLegacyDir()}
              >
                {en ? "Delete" : "删除"}
              </Button>
            ) : null}
          </div>
        </SettingRow>
      ) : null}
    </SettingGroup>
  );
}
