import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ExtAnchoredMenu, ExtBanner, ExtButton, ExtConfirmDialog, ExtDataTable,
  ExtEmptyState, ExtIconButton, ExtKeyValueRow, ExtSegmented, ExtSkeletonPanel,
  ExtStageProgressBar, ExtStatusBadge, ExtToolbar, ExtToolbarSpacer, extMenuAnchor,
  type ExtAnchoredMenuItem, type ExtBannerError, type ExtDataTableColumn,
  type ExtDataTableSort, type ExtIconButtonEvent, type ExtMenuAnchorEventLike,
  type ExtMenuAnchorPoint, type ExtensionFilesApi, type ExtensionServicesApi,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import {
  formatBytes, isServiceOfflineError, parseNonNegativeInt, parsePositiveInt,
  routeTone, statusLabel, toBannerError, type NotifyToast,
} from "../helpers";
import type { TranslateFn } from "../i18n";
import type {
  CatalogAsset, DeploymentView, DeviceInfoResponse, RecommendationResponse, StatusResponse,
} from "../types";
import { LocalModelsDepForm, emptyDeploymentForm, type DeploymentForm } from "./LocalModelsDepForm";
import { LocalModelsLogsDialog } from "./LocalModelsLogsDialog";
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
interface DepFormState { readonly editingId?: string; readonly form: DeploymentForm; }
interface RowMenuState { readonly dep: DeploymentView; readonly anchor: ExtMenuAnchorPoint; }

function isMenuAnchorEvent(
  event: ExtIconButtonEvent | undefined,
): event is ExtIconButtonEvent & ExtMenuAnchorEventLike {
  if (!event || !("currentTarget" in event)) return false;
  const target = event.currentTarget;
  return Boolean(
    target && typeof target === "object" &&
      "getBoundingClientRect" in target && typeof target.getBoundingClientRect === "function",
  );
}

function sortRows<T>(
  rows: readonly T[],
  columns: readonly ExtDataTableColumn<T>[],
  sort: ExtDataTableSort,
): T[] {
  const getter = columns.find((c) => c.key === sort.key)?.sortValue;
  if (!getter) return [...rows];
  return [...rows].sort((a, b) => {
    const va = getter(a);
    const vb = getter(b);
    const cmp = typeof va === "number" && typeof vb === "number"
      ? va - vb
      : String(va).localeCompare(String(vb));
    return sort.dir === "asc" ? cmp : -cmp;
  });
}

export function LocalModelsView({
  api, t, status, files, services, serviceOffline = false, onRefresh, onToast,
}: LocalModelsViewProps): ReactNode {
  const [subTab, setSubTab] = useState<LocalSubTab>("instances");
  const [models, setModels] = useState<CatalogAsset[]>([]);
  const [catalog, setCatalog] = useState<CatalogAsset[]>([]);
  const [deployments, setDeployments] = useState<DeploymentView[]>(status?.deployments ?? []);
  const [devices, setDevices] = useState<DeviceInfoResponse | null>(null);
  const [recommend, setRecommend] = useState<RecommendationResponse | null>(null);
  const [depFormState, setDepFormState] = useState<DepFormState | null>(null);
  const [depFormError, setDepFormError] = useState<ExtBannerError | null>(null);
  const [logsPanel, setLogsPanel] = useState<{ id: string; text: string } | null>(null);
  const [rowMenu, setRowMenu] = useState<RowMenuState | null>(null);
  const [deleteDepId, setDeleteDepId] = useState<string | null>(null);
  const [deleteModel, setDeleteModel] = useState<CatalogAsset | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [loadedOnce, setLoadedOnce] = useState<boolean>(false);
  const [depSort, setDepSort] = useState<ExtDataTableSort>({ key: "id", dir: "asc" });
  const [modelSort, setModelSort] = useState<ExtDataTableSort>({ key: "id", dir: "asc" });
  const [catalogSort, setCatalogSort] = useState<ExtDataTableSort>({ key: "id", dir: "asc" });

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [mRes, cRes, dRes] = await Promise.all([api.modelsList(), api.catalogGet(), api.devices()]);
      setModels(mRes.models ?? []);
      setDeployments(mRes.deployments ?? status?.deployments ?? []);
      setCatalog(cRes.assets ?? cRes.models ?? []);
      setDevices(dRes);
    } catch (err) {
      if (!(serviceOffline && isServiceOfflineError(err))) setBanner(toBannerError(err, t));
    } finally {
      setLoading(false);
      setLoadedOnce(true);
    }
  }, [api, serviceOffline, status?.deployments, t]);

  useEffect(() => {
    if (serviceOffline) return;
    void loadAll();
  }, [loadAll, serviceOffline]);

  const openNewDeployment = () => {
    setDepFormError(null);
    setDepFormState({ form: emptyDeploymentForm() });
  };

  const openEditDeployment = (d: DeploymentView) => {
    setDepFormError(null);
    setDepFormState({
      editingId: d.id,
      form: {
        id: d.id,
        model: d.model,
        modelVersion: d.model_version ?? "",
        backend: d.backend,
        idleMinutes: String(d.idle_minutes),
        context: String(d.tuning?.context ?? 4096),
        gpuLayers: d.tuning?.gpu_layers !== undefined ? String(d.tuning.gpu_layers) : "",
        autoStart: d.auto_start,
      },
    });
  };

  const runRuntime = async (
    action: "start" | "stop" | "restart" | "fallback-cpu" | "rollback",
    id?: string,
  ) => {
    setBusy(`${action}:${id ?? "default"}`);
    setBanner(null);
    try {
      await api.runtimeControl(action, id);
      onToast?.(t("overview.runtimeActionDone"), "ok");
      await loadAll();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const saveDeployment = async () => {
    const depForm = depFormState?.form;
    if (!depForm || !depForm.model.trim()) return;
    setBusy("save-dep");
    setDepFormError(null);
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
      onToast?.(t("local.depSaved"), "ok");
      setDepFormState(null);
      await loadAll();
      await onRefresh();
    } catch (err) {
      setDepFormError(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const prepareDeployment = async (dep: DeploymentView) => {
    setBusy(`prep:${dep.id}`);
    setBanner(null);
    try {
      await api.deploymentPrepare({
        id: dep.id, model: dep.model, model_version: dep.model_version, backend: dep.backend,
      });
      onToast?.(t("local.depPrepared"), "ok");
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const openLogs = async (id: string) => {
    setBusy(`logs:${id}`);
    setBanner(null);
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
    setBanner(null);
    try {
      await api.deploymentDelete(deleteDepId);
      onToast?.(t("local.depDeleted"), "ok");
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
        id: asset.id, kind: asset.kind, version: asset.version,
        backend: asset.backend, repository: asset.repository,
      });
      onToast?.(t("local.installStarted"), "ok");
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
    setBanner(null);
    try {
      await api.modelDelete({
        id: deleteModel.id, name: deleteModel.name, version: deleteModel.version, path: deleteModel.path,
      });
      onToast?.(t("local.modelDeleted"), "ok");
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
    setBanner(null);
    try {
      setRecommend(await api.recommend(status?.settings?.model, status?.settings?.model_version));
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
      onToast?.(t("local.importStarted", { name: entry.name }), "ok");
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
        onToast?.(t("local.engineUiQueued"), "info");
      }
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const rollbackModel = () => {
    setBusy("model-rollback");
    setBanner(null);
    void api.modelRollback().then(() => loadAll()).catch((e) => setBanner(toBannerError(e, t))).finally(() => setBusy(null));
  };

  const depColumns = useMemo<ExtDataTableColumn<DeploymentView>[]>(() => [
    { key: "id", header: t("local.field.id"), width: "minmax(0, 16fr)", mono: true, sortValue: (d) => d.id, render: (d) => d.id },
    { key: "model", header: t("local.field.model"), width: "minmax(0, 26fr)", mono: true, sortValue: (d) => d.model, render: (d) => d.model },
    { key: "backend", header: t("local.field.backend"), width: "minmax(0, 14fr)", mono: true, sortValue: (d) => d.backend, render: (d) => d.backend },
    {
      key: "state", header: t("common.status"), width: "minmax(0, 16fr)",
      sortValue: (d) => d.status?.state || "stopped",
      render: (d) => <ExtStatusBadge tone={routeTone(d.status?.state)} label={statusLabel(d.status?.state, t)} />,
    },
    { key: "port", header: t("local.col.port"), width: "minmax(0, 12fr)", align: "right", mono: true, sortValue: (d) => d.port ?? -1, render: (d) => (d.port ? String(d.port) : t("common.none")) },
    { key: "idle", header: t("local.field.idleMinutes"), width: "minmax(0, 16fr)", align: "right", mono: true, sortValue: (d) => d.idle_minutes, render: (d) => String(d.idle_minutes) },
  ], [t]);

  const assetColumns = useMemo<ExtDataTableColumn<CatalogAsset>[]>(() => [
    { key: "id", header: t("common.name"), width: "minmax(0, 36fr)", mono: true, sortValue: (a) => a.name || a.id, render: (a) => a.name || a.id },
    { key: "kind", header: t("tasks.col.kind"), width: "minmax(0, 16fr)", sortValue: (a) => a.kind, render: (a) => a.kind },
    { key: "ver", header: t("overview.version"), width: "minmax(0, 24fr)", mono: true, sortValue: (a) => a.version || "", render: (a) => a.version || t("common.none") },
    { key: "size", header: t("cache.col.bytes"), width: "minmax(0, 24fr)", mono: true, sortValue: (a) => a.size, render: (a) => formatBytes(a.size) },
  ], [t]);

  const sortedDeployments = useMemo(() => sortRows(deployments, depColumns, depSort), [deployments, depColumns, depSort]);
  const sortedModels = useMemo(() => sortRows(models, assetColumns, modelSort), [models, assetColumns, modelSort]);
  const sortedCatalog = useMemo(() => sortRows(catalog, assetColumns, catalogSort), [catalog, assetColumns, catalogSort]);

  const buildRowMenuItems = (d: DeploymentView): ExtAnchoredMenuItem[] => {
    const isRunning = d.status?.state === "running";
    return [
      {
        label: t("local.start"), icon: "play", disabled: isRunning || busy === `start:${d.id}`,
        disabledReason: isRunning ? t("local.disabled.alreadyRunning") : undefined,
        action: () => void runRuntime("start", d.id),
      },
      {
        label: t("local.stop"), icon: "stop", disabled: !isRunning || busy === `stop:${d.id}`,
        disabledReason: !isRunning ? t("local.disabled.notRunning") : undefined,
        action: () => void runRuntime("stop", d.id),
      },
      {
        label: t("local.prepare"), icon: "package", disabled: busy === `prep:${d.id}`,
        dividerBefore: true, action: () => void prepareDeployment(d),
      },
      {
        label: t("local.viewLogs"), icon: "logs", disabled: busy === `logs:${d.id}`,
        action: () => void openLogs(d.id),
      },
      { label: t("common.edit"), icon: "edit", action: () => openEditDeployment(d) },
      { label: t("common.delete"), icon: "trash", danger: true, dividerBefore: true, action: () => setDeleteDepId(d.id) },
    ];
  };

  const runningImportOp = (status?.operations ?? []).find((op) => op.state === "running" && op.kind === "import");
  const showInitialSkeleton = loading && !loadedOnce;

  return (
    <div className="ms-stack">
      <div className="ms-header">
        <div>
          <h2 className="ms-title">{t("local.title")}</h2>
          <p className="ms-subtitle">{t("local.subtitle")}</p>
        </div>
        <ExtButton icon="refresh" size="sm" variant="secondary" busy={loading} onClick={() => void loadAll()}>{t("common.refresh")}</ExtButton>
      </div>

      <ExtToolbar ariaLabel={t("local.title")}>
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
        <ExtToolbarSpacer />
        {subTab === "instances" ? (
          <ExtButton icon="plus" size="sm" variant="primary" onClick={openNewDeployment}>{t("local.newDeployment")}</ExtButton>
        ) : null}
      </ExtToolbar>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />

      {subTab === "instances" ? (
        <div className="ms-card">
          {showInitialSkeleton && deployments.length === 0 ? (
            <ExtSkeletonPanel variant="table" rows={4} />
          ) : (
            <div className="ms-table-wrap">
              <ExtDataTable
                columns={depColumns}
                rows={sortedDeployments}
                getRowId={(d) => d.id}
                sort={depSort}
                onSortChange={setDepSort}
                hideHeaderWhenEmpty
                empty={<ExtEmptyState summary={t("common.empty")} />}
                expandRowLabel={(_d, expanded) => t(expanded ? "common.collapseDetails" : "common.expandDetails")}
                expandedRowRender={(d) => (
                  <div className="ms-stack-sm">
                    <ExtKeyValueRow label={t("local.field.version")} value={d.model_version || t("common.none")} mono />
                    <ExtKeyValueRow label={t("local.field.context")} value={d.tuning?.context !== undefined ? String(d.tuning.context) : t("common.none")} mono />
                    <ExtKeyValueRow label={t("local.field.gpuLayers")} value={d.tuning?.gpu_layers !== undefined ? String(d.tuning.gpu_layers) : t("common.none")} mono />
                    <ExtKeyValueRow label={t("local.field.idleMinutes")} value={String(d.idle_minutes)} mono />
                    <ExtKeyValueRow label={t("local.field.autoStart")} value={d.auto_start ? t("common.yes") : t("common.no")} />
                  </div>
                )}
                rowActions={(d) => {
                  const isRunning = d.status?.state === "running";
                  const canOpenUi = Boolean(services?.open) && isRunning;
                  const openUiReason = !services?.open
                    ? t("local.disabled.noService")
                    : !isRunning ? t("local.disabled.notRunning") : undefined;
                  return (
                    <div className="ms-row">
                      <ExtButton
                        icon="external" size="sm" variant="secondary"
                        busy={busy === `ui:${d.id}`} disabled={!canOpenUi}
                        disabledReason={openUiReason}
                        onClick={() => void openEngineUi(d.id)}
                      >
                        {t("local.openEngineUi")}
                      </ExtButton>
                      <ExtIconButton
                        icon={isRunning ? "stop" : "play"}
                        label={isRunning ? t("local.stop") : t("local.start")}
                        busy={busy === `${isRunning ? "stop" : "start"}:${d.id}`}
                        onClick={() => void runRuntime(isRunning ? "stop" : "start", d.id)}
                      />
                      <ExtIconButton
                        icon="more" label={t("common.moreActions")} hasPopup="menu"
                        expanded={rowMenu?.dep.id === d.id}
                        onClick={(event) => {
                          event?.stopPropagation?.();
                          if (rowMenu?.dep.id === d.id) { setRowMenu(null); return; }
                          if (isMenuAnchorEvent(event)) setRowMenu({ dep: d, anchor: extMenuAnchor(event, "end") });
                        }}
                      />
                    </div>
                  );
                }}
              />
            </div>
          )}
        </div>
      ) : null}

      {subTab === "models" ? (
        <div className="ms-stack">
          <div className="ms-card">
            <ExtToolbar ariaLabel={t("local.installedModels")}>
              <h3 className="ms-section-title">{t("local.installedModels")}</h3>
              <ExtToolbarSpacer />
              <ExtButton icon="folder" size="sm" variant="primary" busy={busy === "import-file"} disabled={!files?.pick} onClick={() => void handleImportModel("file")}>
                {t("local.importGguf")}
              </ExtButton>
              <ExtButton icon="folder" size="sm" variant="secondary" busy={busy === "import-dir"} disabled={!files?.pick} onClick={() => void handleImportModel("dir")}>
                {t("local.importDir")}
              </ExtButton>
              <ExtButton size="sm" variant="secondary" busy={busy === "model-rollback"} onClick={rollbackModel}>
                {t("local.modelRollback")}
              </ExtButton>
            </ExtToolbar>
            {runningImportOp ? (
              <ExtStageProgressBar
                total={Math.max(1, runningImportOp.total || 1)}
                done={Math.max(0, runningImportOp.progress || 0)}
                indeterminate={!runningImportOp.total}
                label={runningImportOp.step || t("local.importGguf")}
              />
            ) : null}
            {showInitialSkeleton && models.length === 0 ? (
              <ExtSkeletonPanel variant="table" rows={3} />
            ) : (
              <div className="ms-table-wrap">
                <ExtDataTable
                  columns={assetColumns} rows={sortedModels}
                  getRowId={(a) => `${a.kind}-${a.id}-${a.version}`}
                  sort={modelSort} onSortChange={setModelSort} hideHeaderWhenEmpty
                  empty={<ExtEmptyState summary={t("common.empty")} />}
                  rowActions={(a) => (
                    <ExtButton size="sm" variant="danger" onClick={() => setDeleteModel(a)}>{t("common.delete")}</ExtButton>
                  )}
                />
              </div>
            )}
          </div>

          <div className="ms-card">
            <h3 className="ms-section-title">{t("local.catalogAssets")}</h3>
            {showInitialSkeleton && catalog.length === 0 ? (
              <ExtSkeletonPanel variant="table" rows={3} />
            ) : (
              <div className="ms-table-wrap">
                <ExtDataTable
                  columns={assetColumns} rows={sortedCatalog}
                  getRowId={(a) => `${a.kind}-${a.id}-${a.version}`}
                  sort={catalogSort} onSortChange={setCatalogSort} hideHeaderWhenEmpty
                  empty={<ExtEmptyState summary={t("common.empty")} />}
                  rowActions={(a) => (
                    <ExtButton icon="download" size="sm" variant="secondary" busy={busy === `install:${a.id}`} onClick={() => void installAsset(a)}>
                      {t("local.installAsset")}
                    </ExtButton>
                  )}
                />
              </div>
            )}
          </div>
        </div>
      ) : null}

      {subTab === "runtime" ? (
        showInitialSkeleton && !devices ? (
          <div className="ms-card"><ExtSkeletonPanel variant="rows" rows={4} /></div>
        ) : (
          <LocalModelsRuntimeTab
            t={t} devices={devices} recommend={recommend} busy={busy}
            onFetchRecommendation={() => void fetchRecommendation()}
            onRunRuntime={(action) => void runRuntime(action)}
          />
        )
      ) : null}

      <LocalModelsDepForm
        t={t} open={depFormState !== null} editingId={depFormState?.editingId}
        form={depFormState?.form ?? emptyDeploymentForm()} busy={busy === "save-dep"}
        error={depFormError}
        onChange={(next) => setDepFormState((prev) => (prev ? { ...prev, form: next } : { form: next }))}
        onSave={() => void saveDeployment()}
        onClose={() => { setDepFormError(null); setDepFormState(null); }}
      />

      <LocalModelsLogsDialog t={t} logsPanel={logsPanel} onClose={() => setLogsPanel(null)} />

      {rowMenu ? (
        <ExtAnchoredMenu anchor={rowMenu.anchor} label={t("common.moreActions")} onClose={() => setRowMenu(null)} items={buildRowMenuItems(rowMenu.dep)} />
      ) : null}

      <ExtConfirmDialog
        open={deleteDepId !== null} title={t("local.deleteDepTitle")}
        consequence={deleteDepId ? t("local.deleteDepBody", { id: deleteDepId }) : ""}
        confirmLabel={t("common.delete")} cancelLabel={t("common.cancel")}
        danger busy={busy === "del-dep"}
        onConfirm={() => void confirmDeleteDep()} onCancel={() => setDeleteDepId(null)}
      />

      <ExtConfirmDialog
        open={deleteModel !== null} title={t("local.deleteModelTitle")}
        consequence={deleteModel ? t("local.deleteModelBody", { name: deleteModel.name || deleteModel.id }) : ""}
        confirmLabel={t("common.delete")} cancelLabel={t("common.cancel")}
        danger busy={busy === "del-model"}
        onConfirm={() => void confirmDeleteModel()} onCancel={() => setDeleteModel(null)}
      />
    </div>
  );
}
