import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtConfirmDialog,
  ExtDataTable,
  ExtDecisionCard,
  ExtEmptyState,
  ExtInspectorSection,
  ExtKeyValueRow,
  ExtLogView,
  ExtQuoteCard,
  ExtSegmented,
  ExtSelect,
  ExtStatusBadge,
  ExtTextArea,
  type ExtBannerError,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import {
  formatBytes,
  parseNonNegativeInt,
  parsePositiveInt,
  routeTone,
  toBannerError,
  toSuccessBanner,
} from "../helpers";
import type { TranslateFn } from "../i18n";
import type {
  CatalogAsset,
  DeploymentView,
  DeviceInfoResponse,
  RecommendationResponse,
  StatusResponse,
} from "../types";

export interface LocalModelsViewProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly status: StatusResponse | null;
  readonly onRefresh: () => Promise<void>;
}

type LocalSubTab = "instances" | "models" | "runtime";

interface DeploymentForm {
  id: string;
  model: string;
  modelVersion: string;
  backend: string;
  idleMinutes: string;
  context: string;
  gpuLayers: string;
  autoStart: boolean;
}

function emptyDeploymentForm(): DeploymentForm {
  return {
    id: "",
    model: "",
    modelVersion: "",
    backend: "auto",
    idleMinutes: "10",
    context: "4096",
    gpuLayers: "",
    autoStart: false,
  };
}

export function LocalModelsView({ api, t, status, onRefresh }: LocalModelsViewProps): ReactNode {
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
      setBanner(toBannerError(err, t));
    }
  }, [api, status?.deployments, t]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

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
          <ExtButton icon="refresh" variant="secondary" onClick={() => void loadAll()}>
            {t("common.refresh")}
          </ExtButton>
        </div>
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />

      {subTab === "instances" ? (
        <div className="ms-stack">
          <div className="ms-row">
            <ExtButton icon="plus" variant="primary" onClick={() => setDepForm(emptyDeploymentForm())}>
              {t("local.newDeployment")}
            </ExtButton>
          </div>

          {depForm ? (
            <ExtQuoteCard
              title={depForm.id ? t("local.editDeployment", { id: depForm.id }) : t("local.newDeployment")}
              actions={
                <ExtButton icon="close" variant="ghost" onClick={() => setDepForm(null)}>
                  {t("common.close")}
                </ExtButton>
              }
            >
              <div className="ms-stack">
                <div className="ms-row">
                  <div className="ms-field">
                    <span className="ms-field-label">{t("local.field.id")}</span>
                    <ExtTextArea rows={1} value={depForm.id} onChange={(e) => setDepForm({ ...depForm, id: e.target.value })} aria-label={t("local.field.id")} />
                  </div>
                  <div className="ms-field">
                    <span className="ms-field-label">{t("local.field.model")}</span>
                    <ExtTextArea rows={1} value={depForm.model} onChange={(e) => setDepForm({ ...depForm, model: e.target.value })} aria-label={t("local.field.model")} />
                  </div>
                  <div className="ms-field">
                    <span className="ms-field-label">{t("local.field.version")}</span>
                    <ExtTextArea rows={1} value={depForm.modelVersion} onChange={(e) => setDepForm({ ...depForm, modelVersion: e.target.value })} aria-label={t("local.field.version")} />
                  </div>
                </div>
                <div className="ms-row">
                  <div className="ms-field">
                    <ExtSelect
                      label={t("local.field.backend")}
                      value={depForm.backend}
                      options={[
                        { value: "auto", label: "auto" },
                        { value: "cpu", label: "cpu" },
                        { value: "cuda", label: "cuda" },
                        { value: "metal", label: "metal" },
                      ]}
                      onChange={(next) => setDepForm({ ...depForm, backend: next })}
                    />
                  </div>
                  <div className="ms-field">
                    <span className="ms-field-label">{t("local.field.idleMinutes")}</span>
                    <ExtTextArea rows={1} value={depForm.idleMinutes} onChange={(e) => setDepForm({ ...depForm, idleMinutes: e.target.value })} aria-label={t("local.field.idleMinutes")} />
                  </div>
                  <div className="ms-field">
                    <span className="ms-field-label">{t("local.field.context")}</span>
                    <ExtTextArea rows={1} value={depForm.context} onChange={(e) => setDepForm({ ...depForm, context: e.target.value })} aria-label={t("local.field.context")} />
                  </div>
                  <div className="ms-field">
                    <span className="ms-field-label">{t("local.field.gpuLayers")}</span>
                    <ExtTextArea rows={1} value={depForm.gpuLayers} onChange={(e) => setDepForm({ ...depForm, gpuLayers: e.target.value })} aria-label={t("local.field.gpuLayers")} />
                  </div>
                </div>
                <ExtDecisionCard
                  density="row"
                  title={t("local.field.autoStart")}
                  checked={depForm.autoStart}
                  onCheckedChange={(checked) => setDepForm({ ...depForm, autoStart: checked })}
                />
                <div className="ms-row">
                  <ExtButton variant="primary" busy={busy === "save-dep"} onClick={() => void saveDeployment()}>
                    {t("common.save")}
                  </ExtButton>
                  <ExtButton variant="ghost" onClick={() => setDepForm(null)}>
                    {t("common.cancel")}
                  </ExtButton>
                </div>
              </div>
            </ExtQuoteCard>
          ) : null}

          <div className="ms-card">
            <div className="ms-table-wrap">
              <ExtDataTable
                columns={[
                  { key: "id", header: t("local.field.id"), width: "16%", mono: true, render: (d) => d.id },
                  { key: "model", header: t("local.field.model"), width: "26%", mono: true, render: (d) => d.model },
                  { key: "backend", header: t("local.field.backend"), width: "14%", mono: true, render: (d) => d.backend },
                  {
                    key: "state",
                    header: t("common.status"),
                    width: "16%",
                    render: (d) => <ExtStatusBadge tone={routeTone(d.status?.state)} label={d.status?.state || t("status.stopped")} />,
                  },
                  { key: "port", header: "Port", width: "12%", mono: true, render: (d) => (d.port ? String(d.port) : t("common.none")) },
                  { key: "idle", header: t("local.field.idleMinutes"), width: "16%", mono: true, render: (d) => String(d.idle_minutes) },
                ]}
                rows={deployments}
                getRowId={(d) => d.id}
                empty={<ExtEmptyState summary={t("common.empty")} />}
                rowActions={(d) => (
                  <div className="ms-row">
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
            <div className="ms-table-wrap">
              <ExtDataTable
                columns={[
                  { key: "id", header: t("common.name"), width: "36%", mono: true, render: (a) => a.name || a.id },
                  { key: "kind", header: "Kind", width: "16%", render: (a) => a.kind },
                  { key: "ver", header: "Version", width: "24%", mono: true, render: (a) => a.version || t("common.none") },
                  { key: "size", header: "Size", width: "24%", mono: true, render: (a) => formatBytes(a.size) },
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
                  { key: "id", header: t("common.name"), width: "36%", mono: true, render: (a) => a.name || a.id },
                  { key: "kind", header: "Kind", width: "16%", render: (a) => a.kind },
                  { key: "ver", header: "Version", width: "24%", mono: true, render: (a) => a.version || t("common.none") },
                  { key: "size", header: "Size", width: "24%", mono: true, render: (a) => formatBytes(a.size) },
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
          <div className="ms-note">{t("local.nativeNote")}</div>
        </div>
      ) : null}

      {subTab === "runtime" ? (
        <div className="ms-stack">
          <div className="ms-card">
            <ExtInspectorSection title={t("local.deviceSection")}>
              <ExtKeyValueRow
                label={t("local.deviceOs")}
                value={devices ? `${devices.os} / ${devices.arch}` : t("common.none")}
                mono
              />
              <ExtKeyValueRow
                label={t("local.deviceCpu")}
                value={devices ? `${devices.cpu_cores} cores · ${devices.memory}` : t("common.none")}
                mono
              />
              <ExtKeyValueRow
                label={t("local.deviceAccel")}
                value={
                  devices
                    ? `CUDA: ${devices.cuda ? t("common.yes") : t("common.no")} · Metal: ${devices.metal ? t("common.yes") : t("common.no")}`
                    : t("common.none")
                }
              />
              <ExtKeyValueRow
                label={t("local.deviceGpus")}
                value={devices?.gpus?.length ? devices.gpus.join(", ") : t("common.none")}
              />
            </ExtInspectorSection>
            <div className="ms-row">
              <ExtButton variant="secondary" busy={busy === "recommend"} onClick={() => void fetchRecommendation()}>
                {t("local.recommendBtn")}
              </ExtButton>
              <ExtButton variant="secondary" onClick={() => void runRuntime("fallback-cpu")}>
                {t("local.fallbackCpu")}
              </ExtButton>
              <ExtButton variant="ghost" onClick={() => void runRuntime("rollback")}>
                {t("local.runtimeRollback")}
              </ExtButton>
            </div>
            {recommend ? (
              <div className="ms-note">
                {t("local.recommendResult", {
                  backend: recommend.backend,
                  size: formatBytes(recommend.estimated_bytes),
                })}
              </div>
            ) : null}
          </div>
        </div>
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
