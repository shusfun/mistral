import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtConfirmDialog,
  ExtDataTable,
  ExtEmptyState,
  ExtLogView,
  ExtQuoteCard,
  ExtSegmented,
  ExtStageProgressBar,
  ExtStatusBadge,
  type ExtBannerError,
  type ExtensionFilesApi,
  type ExtensionServicesApi,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import {
  formatBytes,
  isServiceOfflineError,
  parseNonNegativeInt,
  parsePositiveInt,
  routeTone,
  toBannerError,
  toSuccessBanner,
  type NotifyToast,
} from "../helpers";
import type { TranslateFn } from "../i18n";
import type {
  CatalogAsset,
  DeploymentView,
  DeviceInfoResponse,
  RecommendationResponse,
  StatusResponse,
} from "../types";
import { LocalModelsDepForm, emptyDeploymentForm, type DeploymentForm } from "./LocalModelsDepForm";
import { LocalModelsRuntimeTab } from "./LocalModelsRuntimeTab";

export interface LocalModelsViewProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly status: StatusResponse | null;
  readonly files?: ExtensionFilesApi;
  readonly services?: ExtensionServicesApi;
  readonly serviceOffline?: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onToast?: NotifyToast;
}

type LocalSubTab = "instances" | "models" | "runtime";

export function LocalModelsView({ api, t, status, files, services, serviceOffline = false, onRefresh }: LocalModelsViewProps): ReactNode {
  const [subTab, setSubTab] = useState<LocalSubTab>("instances");
  const [models, setModels] = useState<CatalogAsset[]>([]);
  const [catalog, setCatalog] = useState<CatalogAsset[]>([]);
  const [deployments, setDeployments] = useState<DeploymentView[]>(status?.deployments ?? []);
  const [devices, setDevices] = useState<DeviceInfoResponse | null>(null);
  const [recommend, setRecommend] = useState<RecommendationResponse | null>(null);
  const [depForm, setDepForm] = useState<DeploymentForm | null>(null);
  const [logsPanel, setLogsPanel] = useState<{ id: string; text: string } | null>(null);
  const [deleteDepId, setDeleteDepId] = useState<string | null>(null);
  const [deleteModel, setDeleteModel] = useState<CatalogAsset | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [mRes, cRes, dRes] = await Promise.all([
        api.modelsList(),
        api.catalogGet(),
        api.devices(),
      ]);
      setModels(mRes.models ?? []);
      setDeployments(mRes.deployments ?? status?.deployments ?? []);
      setCatalog(cRes.assets ?? cRes.models ?? []);
      setDevices(dRes);
    } catch (err) {
      if (!(serviceOffline && isServiceOfflineError(err))) {
        setBanner(toBannerError(err, t));
      }
    }
  }, [api, serviceOffline, status?.deployments, t]);

  useEffect(() => {
    if (serviceOffline) return;
    void loadAll();
  }, [loadAll, serviceOffline]);

  const runRuntime = async (action: "start" | "stop" | "restart" | "fallback-cpu" | "rollback", id?: string) => {
    setBusy(`${action}:${id ?? "default"}`);
    setBanner(null);
    try {
      await api.runtimeControl(action, id);
      setBanner(toSuccessBanner(t("overview.runtimeActionDone")));
      await loadAll();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const saveDeployment = async () => {
    if (!depForm || !depForm.model.trim()) return;
    setBusy("save-dep");
    setBanner(null);
    try {
      const tuning: Record<string, unknown> = {};
      const ctxLen = parsePositiveInt(depForm.context);
      const gpuLayers = parseNonNegativeInt(depForm.gpuLayers);
      if (ctxLen !== null) tuning.context = ctxLen;
      if (gpuLayers !== null) tuning.gpu_layers = gpuLayers;
      await api.deploymentSave({
        id: depForm.id.trim() || undefined,
        model: depForm.model.trim(),
        model_version: depForm.modelVersion.trim() || undefined,
        backend: depForm.backend,
        auto_start: depForm.autoStart,
        idle_minutes: parseNonNegativeInt(depForm.idleMinutes) ?? 10,
        tuning,
      });
      setBanner(toSuccessBanner(t("local.depSaved")));
      setDepForm(null);
      await loadAll();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const prepareDeployment = async (dep: DeploymentView) => {
    setBusy(`prep:${dep.id}`);
    setBanner(null);
    try {
      await api.deploymentPrepare({
        id: dep.id,
        model: dep.model,
        model_version: dep.model_version,
        backend: dep.backend,
      });
      setBanner(toSuccessBanner(t("local.depPrepared")));
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const openLogs = async (id: string) => {
    setBusy(`logs:${id}`);
    try {
      const res = await api.deploymentLogs(id);
      setLogsPanel({ id, text: res.logs || "" });
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const confirmDeleteDep = async () => {
    if (!deleteDepId) return;
    setBusy("del-dep");
    try {
      await api.deploymentDelete(deleteDepId);
      setBanner(toSuccessBanner(t("local.depDeleted")));
      setDeleteDepId(null);
      await loadAll();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const installAsset = async (asset: CatalogAsset) => {
    setBusy(`install:${asset.id}`);
    setBanner(null);
    try {
      await api.assetInstall({
        id: asset.id,
        kind: asset.kind,
        version: asset.version,
        backend: asset.backend,
        repository: asset.repository,
      });
      setBanner(toSuccessBanner(t("local.installStarted")));
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const confirmDeleteModel = async () => {
    if (!deleteModel) return;
    setBusy("del-model");
    try {
      await api.modelDelete({
        id: deleteModel.id,
        name: deleteModel.name,
        version: deleteModel.version,
        path: deleteModel.path,
      });
      setBanner(toSuccessBanner(t("local.modelDeleted")));
      setDeleteModel(null);
      await loadAll();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const fetchRecommendation = async () => {
    setBusy("recommend");
    try {
      const res = await api.recommend(status?.settings?.model, status?.settings?.model_version);
      setRecommend(res);
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const handleImportModel = async (pickMode: "file" | "dir") => {
    if (!files?.pick) {
      setBanner({ kind: "business", message: t("translate.hostFilesUnavailable") });
      return;
    }
    try {
      const picked = await files.pick({
        mode: pickMode,
        title: pickMode === "file" ? t("local.importGguf") : t("local.importDir"),
        scope: "local-model-import",
        filters: pickMode === "file" ? [{ displayName: "GGUF Model", pattern: "*.gguf" }] : undefined,
      });
      const entry = picked.entries[0];
      if (!entry) return;
      setBusy(`import-${pickMode}`);
      setBanner(null);
      await api.modelImport(entry.path);
      setBanner(toSuccessBanner(t("local.importStarted", { name: entry.name })));
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const openEngineUi = async (id: string) => {
    if (!services?.open) {
      setBanner({ kind: "business", message: t("local.hostServicesUnavailable") });
      return;
    }
    setBusy(`ui:${id}`);
    setBanner(null);
    try {
      const ticket = await api.deploymentUiTicket(id);
      const res = await services.open("infer", ticket.path);
      if ("state" in res && res.state === "queued") {
        setBanner(toSuccessBanner(t("local.engineUiQueued")));
      }
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const runningImportOp = (status?.operations ?? []).find(
    (op) => op.state === "running" && op.kind === "import",
  );

  return (
    <div className="ms-stack">
      <div className="ms-header">
        <div>
          <h2 className="ms-title">{t("local.title")}</h2>
          <p className="ms-subtitle">{t("local.subtitle")}</p>
        </div>
        <div className="ms-row">
          <ExtSegmented<LocalSubTab>
            ariaLabel={t("local.title")}
            value={subTab}
            onChange={setSubTab}
            options={[
              { value: "instances", label: t("local.tab.instances"), count: deployments.length },
              { value: "models", label: t("local.tab.models"), count: models.length },
              { value: "runtime", label: t("local.tab.runtime") },
            ]}
          />
          {subTab === "instances" ? (
            <ExtButton icon="plus" variant="primary" onClick={() => setDepForm(emptyDeploymentForm())}>
              {t("local.newDeployment")}
            </ExtButton>
          ) : null}
          <ExtButton icon="refresh" variant="secondary" onClick={() => void loadAll()}>
            {t("common.refresh")}
          </ExtButton>
        </div>
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />

      {subTab === "instances" ? (
        <div className="ms-stack">
          {depForm ? (
            <LocalModelsDepForm
              t={t}
              form={depForm}
              busy={busy === "save-dep"}
              onChange={setDepForm}
              onSave={() => void saveDeployment()}
              onClose={() => setDepForm(null)}
            />
          ) : null}

          <div className="ms-card">
            <div className="ms-table-wrap">
              <ExtDataTable
                columns={[
                  { key: "id", header: t("local.field.id"), width: "minmax(0, 16fr)", mono: true, render: (d) => d.id },
                  { key: "model", header: t("local.field.model"), width: "minmax(0, 26fr)", mono: true, render: (d) => d.model },
                  { key: "backend", header: t("local.field.backend"), width: "minmax(0, 14fr)", mono: true, render: (d) => d.backend },
                  {
                    key: "state",
                    header: t("common.status"),
                    width: "minmax(0, 16fr)",
                    render: (d) => <ExtStatusBadge tone={routeTone(d.status?.state)} label={d.status?.state || t("status.stopped")} />,
                  },
                  { key: "port", header: t("local.col.port"), width: "minmax(0, 12fr)", mono: true, render: (d) => (d.port ? String(d.port) : t("common.none")) },
                  { key: "idle", header: t("local.field.idleMinutes"), width: "minmax(0, 16fr)", mono: true, render: (d) => String(d.idle_minutes) },
                ]}
                rows={deployments}
                getRowId={(d) => d.id}
                empty={<ExtEmptyState summary={t("common.empty")} />}
                rowActions={(d) => (
                  <div className="ms-row">
                    {d.status?.state === "running" ? (
                      <ExtButton
                        icon="external"
                        variant="secondary"
                        busy={busy === `ui:${d.id}`}
                        disabled={!services?.open}
                        onClick={() => void openEngineUi(d.id)}
                      >
                        {t("local.openEngineUi")}
                      </ExtButton>
                    ) : null}
                    <ExtButton variant="ghost" onClick={() => void runRuntime("start", d.id)}>{t("local.start")}</ExtButton>
                    <ExtButton variant="ghost" onClick={() => void runRuntime("stop", d.id)}>{t("local.stop")}</ExtButton>
                    <ExtButton variant="ghost" onClick={() => void prepareDeployment(d)}>{t("local.prepare")}</ExtButton>
                    <ExtButton variant="ghost" onClick={() => void openLogs(d.id)}>{t("local.viewLogs")}</ExtButton>
                    <ExtButton
                      variant="ghost"
                      onClick={() =>
                        setDepForm({
                          id: d.id,
                          model: d.model,
                          modelVersion: d.model_version ?? "",
                          backend: d.backend,
                          idleMinutes: String(d.idle_minutes),
                          context: String(d.tuning?.context ?? 4096),
                          gpuLayers: d.tuning?.gpu_layers !== undefined ? String(d.tuning.gpu_layers) : "",
                          autoStart: d.auto_start,
                        })
                      }
                    >
                      {t("common.edit")}
                    </ExtButton>
                    <ExtButton variant="danger" onClick={() => setDeleteDepId(d.id)}>{t("common.delete")}</ExtButton>
                  </div>
                )}
              />
            </div>
          </div>

          {logsPanel ? (
            <ExtQuoteCard
              title={t("local.logsTitle", { id: logsPanel.id })}
              actions={
                <ExtButton icon="close" variant="ghost" onClick={() => setLogsPanel(null)}>
                  {t("common.close")}
                </ExtButton>
              }
            >
              <ExtLogView
                lines={logsPanel.text.split(/\r?\n/).filter(Boolean)}
                mode="compact"
                empty={<ExtEmptyState summary={t("common.empty")} />}
              />
            </ExtQuoteCard>
          ) : null}
        </div>
      ) : null}

      {subTab === "models" ? (
        <div className="ms-stack">
          <div className="ms-card">
            <div className="ms-row-between">
              <h3 className="ms-section-title">{t("local.installedModels")}</h3>
              <div className="ms-row">
                <ExtButton
                  icon="folder"
                  variant="primary"
                  busy={busy === "import-file"}
                  disabled={!files?.pick}
                  onClick={() => void handleImportModel("file")}
                >
                  {t("local.importGguf")}
                </ExtButton>
                <ExtButton
                  icon="folder"
                  variant="secondary"
                  busy={busy === "import-dir"}
                  disabled={!files?.pick}
                  onClick={() => void handleImportModel("dir")}
                >
                  {t("local.importDir")}
                </ExtButton>
                <ExtButton
                  variant="secondary"
                  busy={busy === "model-rollback"}
                  onClick={() => {
                    setBusy("model-rollback");
                    void api.modelRollback().then(() => loadAll()).catch((e) => setBanner(toBannerError(e, t))).finally(() => setBusy(null));
                  }}
                >
                  {t("local.modelRollback")}
                </ExtButton>
              </div>
            </div>
            {runningImportOp ? (
              <ExtStageProgressBar
                total={Math.max(1, runningImportOp.total || 1)}
                done={Math.max(0, runningImportOp.progress || 0)}
                indeterminate={!runningImportOp.total}
                label={runningImportOp.step || t("local.importGguf")}
              />
            ) : null}
            <div className="ms-table-wrap">
              <ExtDataTable
                columns={[
                  { key: "id", header: t("common.name"), width: "minmax(0, 36fr)", mono: true, render: (a) => a.name || a.id },
                  { key: "kind", header: t("tasks.col.kind"), width: "minmax(0, 16fr)", render: (a) => a.kind },
                  { key: "ver", header: t("overview.version"), width: "minmax(0, 24fr)", mono: true, render: (a) => a.version || t("common.none") },
                  { key: "size", header: t("cache.col.bytes"), width: "minmax(0, 24fr)", mono: true, render: (a) => formatBytes(a.size) },
                ]}
                rows={models}
                getRowId={(a) => `${a.kind}-${a.id}-${a.version}`}
                empty={<ExtEmptyState summary={t("common.empty")} />}
                rowActions={(a) => (
                  <ExtButton variant="danger" onClick={() => setDeleteModel(a)}>{t("common.delete")}</ExtButton>
                )}
              />
            </div>
          </div>

          <div className="ms-card">
            <h3 className="ms-section-title">{t("local.catalogAssets")}</h3>
            <div className="ms-table-wrap">
              <ExtDataTable
                columns={[
                  { key: "id", header: t("common.name"), width: "minmax(0, 36fr)", mono: true, render: (a) => a.name || a.id },
                  { key: "kind", header: t("tasks.col.kind"), width: "minmax(0, 16fr)", render: (a) => a.kind },
                  { key: "ver", header: t("overview.version"), width: "minmax(0, 24fr)", mono: true, render: (a) => a.version || t("common.none") },
                  { key: "size", header: t("cache.col.bytes"), width: "minmax(0, 24fr)", mono: true, render: (a) => formatBytes(a.size) },
                ]}
                rows={catalog}
                getRowId={(a) => `${a.kind}-${a.id}-${a.version}`}
                empty={<ExtEmptyState summary={t("common.empty")} />}
                rowActions={(a) => (
                  <ExtButton
                    icon="download"
                    variant="secondary"
                    busy={busy === `install:${a.id}`}
                    onClick={() => void installAsset(a)}
                  >
                    {t("local.installAsset")}
                  </ExtButton>
                )}
              />
            </div>
          </div>
        </div>
      ) : null}

      {subTab === "runtime" ? (
        <LocalModelsRuntimeTab
          t={t}
          devices={devices}
          recommend={recommend}
          busy={busy}
          onFetchRecommendation={() => void fetchRecommendation()}
          onRunRuntime={(action) => void runRuntime(action)}
        />
      ) : null}

      <ExtConfirmDialog
        open={deleteDepId !== null}
        title={t("local.deleteDepTitle")}
        consequence={deleteDepId ? t("local.deleteDepBody", { id: deleteDepId }) : ""}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        danger
        busy={busy === "del-dep"}
        onConfirm={() => void confirmDeleteDep()}
        onCancel={() => setDeleteDepId(null)}
      />

      <ExtConfirmDialog
        open={deleteModel !== null}
        title={t("local.deleteModelTitle")}
        consequence={deleteModel ? t("local.deleteModelBody", { name: deleteModel.name || deleteModel.id }) : ""}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        danger
        busy={busy === "del-model"}
        onConfirm={() => void confirmDeleteModel()}
        onCancel={() => setDeleteModel(null)}
      />
    </div>
  );
}
