import { useState } from "preact/hooks";
import {
  Button,
  FeedbackBanner,
  IconDownload,
  IconRefresh,
  SegmentedControl,
  feedbackStore,
  runTracked,
  toast,
  useFeedbackStore,
} from "@shared/design-system";
import { api } from "../../api";
import { OperationProgress } from "../../components/OperationProgress";
import { extractLatestInstallOp } from "../../deployment-ops";
import { humanizePlatform } from "../../format";
import { toUiLang, type ManagerLocale } from "../../i18n";
import { resolveTaskTriggerError } from "../../long-task";
import { formatOperationKind } from "../../operation-labels";
import type {
  DeviceInfoResponse,
  OperationItem,
  RouteId,
  StatusResponse,
} from "../../types";
import { FaultBanner } from "../../ui/fault-banner";
import { Menu } from "../../ui/overlays";
import { Section, Skeleton } from "../../ui/primitives";
import { SavedHint, useSavedHint } from "../../ui/saved-hint";
import { StatusText } from "../../ui/status-text";
import { IconRotateLeft } from "./local-icons";
import type { useLocalAssets } from "./assets-cache";
import {
  accelBadge,
  actualBackendLabel,
  formatCpuMemoryLine,
  formatGpuSummaryLine,
  formatRuntimeVersionLabel,
  formatSystemNotesLine,
  resolveAccelSegmentedOptions,
  runtimeFailureView,
  type DeviceDetectState,
} from "./device-view";

type LocalAssetsHandle = ReturnType<typeof useLocalAssets>;

export function RuntimeTab({
  data,
  deviceInfo,
  deviceDetectState,
  assets,
  locale,
  onRefresh,
  onDetect,
  onNavigate,
}: {
  data: StatusResponse;
  deviceInfo: DeviceInfoResponse | null;
  deviceDetectState: DeviceDetectState;
  assets: LocalAssetsHandle;
  locale: ManagerLocale;
  onRefresh: (trace?: string) => Promise<void>;
  onDetect: () => Promise<void>;
  onNavigate: (route: RouteId, subPath?: string) => void;
}) {
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const [savedToken, markSaved] = useSavedHint();
  const [backendError, setBackendError] = useState<string | null>(null);
  const [showFailureDetail, setShowFailureDetail] = useState(false);

  const osKey = deviceInfo?.os || data.platform;
  const badge = accelBadge(deviceInfo, deviceDetectState, uiLang);
  const systemNotes = formatSystemNotesLine(deviceInfo, uiLang);
  const engineInstallOp = extractLatestInstallOp(data.operations, "engine");
  const engineDownloading = engineInstallOp?.state === "running";
  const failureView = runtimeFailureView(
    engineInstallOp,
    { ...data.settings, selected_backend: data.selected_backend },
    uiLang,
  );
  const engineInstalled = Boolean((data.settings.engine || "").trim());
  const currentBackend = data.settings.backend || "auto";
  const segOptions = resolveAccelSegmentedOptions(locale, osKey, {
    deviceInfo,
    configuredBackend: currentBackend,
    selectedBackend: data.selected_backend,
    engine: data.settings.engine,
    saving: store.isBusy("runtime:save-backend"),
  });
  const disabledReasons = segOptions.filter((o) => o.disabled && o.reason);

  const handleCancelOp = (op: OperationItem) =>
    runTracked({ key: `op:cancel:${op.id}`, scope: "runtime", lang: uiLang }, async () => {
      await api("/api/v1/tasks/cancel", { id: op.id });
      await onRefresh();
    });

  const handleChangeBackend = (nextBackend: string) => {
    if (nextBackend === currentBackend) return;
    const prevBackend = currentBackend;
    setBackendError(null);
    assets.setBackend(nextBackend);
    void assets.fetchAssets({ backend: nextBackend });
    void runTracked(
      { key: "runtime:save-backend", scope: "runtime", lang: uiLang },
      async () => {
        try {
          await api("/api/v1/settings", { backend: nextBackend });
          await onRefresh();
          markSaved();
        } catch (err) {
          assets.setBackend(prevBackend);
          void assets.fetchAssets({ backend: prevBackend });
          const resolved = resolveTaskTriggerError(err, uiLang);
          if (!resolved.cancelled) {
            setBackendError(resolved.message);
          }
        }
      },
    );
  };

  const handleInstallEngine = (backendOverride?: string, idOverride?: string) =>
    runTracked(
      { key: "runtime:install-engine", scope: "runtime", lang: uiLang },
      async () => {
        try {
          feedbackStore.clearBanner("runtime");
          await api("/api/v1/assets/install", {
            kind: "engine",
            id: idOverride ?? assets.engineAsset?.id ?? "",
            backend: backendOverride || assets.backend || currentBackend,
          });
          await onRefresh();
        } catch (err) {
          const resolved = resolveTaskTriggerError(err, uiLang);
          if (!resolved.cancelled) {
            feedbackStore.setBanner("runtime", {
              tone: "error",
              message: resolved.message,
              detail: resolved.detail,
            });
          }
        }
      },
    );

  const handleRollbackEngine = () =>
    runTracked({ key: "runtime:rb-engine", scope: "runtime", lang: uiLang }, async () => {
      await api("/api/v1/runtime/rollback", {});
      await onRefresh();
      toast(
        en ? "Rolled back to previous runtime." : "已回滚到上一版运行时。",
        "success",
      );
    });

  const handleRedetect = () =>
    runTracked({ key: "device:detect", scope: "runtime", lang: uiLang }, onDetect);

  const runtimeMoreItems = data.settings.previous_engine
    ? [
        {
          key: "rollback",
          label: en ? "Roll back to previous version" : "回滚到上一版",
          icon: <IconRotateLeft size={14} />,
          disabled: store.isBusy("runtime:rb-engine"),
          onSelect: () => void handleRollbackEngine(),
        },
      ]
    : [];

  const hardwareSection = (
    <Section
      title={en ? "Local hardware" : "本机硬件"}
      actions={
        <div class="lm-inline-row">
          <StatusText state={badge.state} label={badge.label} lang={uiLang} />
          <Button
            size="sm"
            variant="ghost"
            icon={<IconRefresh size={13} />}
            busy={store.isBusy("device:detect") || deviceDetectState === "detecting"}
            onClick={() => void handleRedetect()}
          >
            {en ? "Re-detect" : "重新检测"}
          </Button>
        </div>
      }
    >
      {deviceDetectState === "detecting" && !deviceInfo ? (
        <Skeleton rows={3} height={36} label={en ? "Detecting hardware…" : "检测硬件中…"} />
      ) : deviceDetectState === "failed" && !deviceInfo ? (
        <FaultBanner
          tone="attention"
          reason={en ? "Hardware detection failed" : "未知"}
          impact={
            en
              ? "Could not read GPU and memory information."
              : "未能读取显卡与内存信息。"
          }
          action={{
            label: en ? "Re-detect" : "重新检测",
            onClick: () => void handleRedetect(),
          }}
        />
      ) : (
        <div class="lm-kv-list">
          <div class="lm-kv-row">
            <span class="lm-kv-key">{en ? "Graphics" : "显卡"}</span>
            <span class="lm-kv-val">{formatGpuSummaryLine(deviceInfo, uiLang)}</span>
          </div>
          <div class="lm-kv-row">
            <span class="lm-kv-key">{en ? "CPU & memory" : "处理器与内存"}</span>
            <span class="lm-kv-val">{formatCpuMemoryLine(deviceInfo, uiLang)}</span>
          </div>
          <div class="lm-kv-row">
            <span class="lm-kv-key">{en ? "Platform" : "系统"}</span>
            <span class="lm-kv-val">{humanizePlatform(data.platform, uiLang)}</span>
          </div>
          {systemNotes ? (
            <div class="lm-kv-row">
              <span class="lm-kv-key">{en ? "Dependencies" : "系统说明"}</span>
              <span class="lm-kv-val lm-muted">{systemNotes}</span>
            </div>
          ) : null}
        </div>
      )}
    </Section>
  );

  const accelSection = (
    <Section title={en ? "Inference acceleration" : "推理加速"}>
      <div class="lm-kv-row lm-kv-plain">
        <div class="lm-cell-stack">
          <span class="lm-kv-key">
            {en ? "Acceleration mode" : "加速方式"}
          </span>
          <span class="lm-cell-sub">
            {en
              ? `Active: ${actualBackendLabel(currentBackend, data.selected_backend, deviceInfo, deviceDetectState, uiLang)}`
              : `当前实际：${actualBackendLabel(currentBackend, data.selected_backend, deviceInfo, deviceDetectState, uiLang)}`}
          </span>
        </div>
        <div class="lm-inline-row">
          <SavedHint token={savedToken} lang={uiLang} />
          <SegmentedControl
            value={currentBackend}
            options={segOptions.map((o) => ({
              value: o.value,
              label: o.reason ? <span title={o.reason}>{o.label}</span> : o.label,
              disabled: o.disabled,
            }))}
            onChange={handleChangeBackend}
            ariaLabel={en ? "Acceleration mode" : "加速方式"}
          />
        </div>
      </div>
      {disabledReasons.length > 0 ? (
        <div class="lm-kv-row lm-kv-plain">
          <div class="lm-cell-stack">
            {disabledReasons.map((o) => (
              <span key={o.value} class="lm-cell-sub">
                {en ? `${o.label} unavailable: ${o.reason}` : `${o.label} 不可选：${o.reason}`}
              </span>
            ))}
          </div>
        </div>
      ) : null}
      {backendError ? (
        <div class="lm-inline-banner">
          <FaultBanner reason={backendError} />
        </div>
      ) : null}
    </Section>
  );

  const runtimeSection = (
    <Section
      title={en ? "Runtime" : "运行时"}
      actions={
        <div class="lm-inline-row">
          <Button
            size="sm"
            variant="secondary"
            icon={<IconRefresh size={13} />}
            busy={assets.loading}
            onClick={() => void assets.fetchAssets({ refresh: true })}
          >
            {en ? "Check updates" : "检查更新"}
          </Button>
          {failureView ? null : (
            <Button
              size="sm"
              variant={!engineInstalled ? "primary" : "secondary"}
              icon={<IconDownload size={13} />}
              disabled={engineDownloading}
              busy={store.isBusy("runtime:install-engine")}
              onClick={() => void handleInstallEngine()}
            >
              {engineDownloading
                ? en
                  ? "Installing…"
                  : "安装中…"
                : engineInstalled
                  ? en
                    ? "Update / Reinstall"
                    : "更新或重装"
                  : en
                    ? "Install runtime"
                    : "安装运行时"}
            </Button>
          )}
          {runtimeMoreItems.length > 0 ? (
            <Menu
              label={en ? "More runtime actions" : "更多运行时操作"}
              items={runtimeMoreItems}
            />
          ) : null}
        </div>
      }
    >
      <div class="lm-kv-row lm-kv-plain">
        <span class="lm-kv-key">{en ? "Current version" : "当前版本"}</span>
        <span class="lm-kv-val">
          {engineInstalled ? (
            formatRuntimeVersionLabel(data.settings, uiLang)
          ) : (
            <>
              {formatRuntimeVersionLabel(data.settings, uiLang)}
              {" · "}
              <span class="lm-muted">
                {en ? "Install to start local models" : "安装后才能启动本地模型"}
              </span>
            </>
          )}
        </span>
      </div>

      {engineDownloading && engineInstallOp ? (
        <div class="lm-inline-banner">
          <OperationProgress
            op={engineInstallOp}
            kindLabel={formatOperationKind("install", uiLang)}
            compact
            hideHeader
            lang={uiLang}
            busyCancel={store.isBusy(`op:cancel:${engineInstallOp.id}`)}
            onCancel={() => void handleCancelOp(engineInstallOp)}
          />
        </div>
      ) : null}

      {failureView ? (
        <div class="lm-inline-banner">
          <FaultBanner
            reason={failureView.reason}
            impact={
              <span class="lm-fault-impact">
                <span>{failureView.impact}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    failureView.detail
                      ? setShowFailureDetail((prev) => !prev)
                      : onNavigate("tasks", "logs")
                  }
                >
                  {en ? "View detailed log" : "查看详细日志"}
                </Button>
              </span>
            }
            action={!failureView.canFallbackCpu && !failureView.retryable ? undefined : {
              label: failureView.primaryLabel,
              onClick: () =>
                failureView.canFallbackCpu
                  ? void handleInstallEngine("cpu", failureView.assetId)
                  : void handleInstallEngine(undefined, failureView.assetId || undefined),
            }}
          />
          {failureView.detail && showFailureDetail ? (
            <pre class="lm-log-pre lm-failure-links">{failureView.detail}</pre>
          ) : null}
        </div>
      ) : null}
    </Section>
  );

  return (
    <div class="lm-tab-stack">
      <FeedbackBanner scope="runtime" lang={uiLang} />
      {engineInstalled ? (
        <>
          {hardwareSection}
          {accelSection}
          {runtimeSection}
        </>
      ) : (
        <>
          {runtimeSection}
          {hardwareSection}
          {accelSection}
        </>
      )}
    </div>
  );
}
