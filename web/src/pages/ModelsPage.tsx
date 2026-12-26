import { useEffect, useState } from "preact/hooks";
import {
  Badge,
  Button,
  DataList,
  FeedbackBanner,
  IconDownload,
  IconRefresh,
  IconTrash,
  IconUpload,
  Select,
  SettingGroup,
  SettingRow,
  StateBlock,
  TextInput,
  confirmAction,
  feedbackStore,
  formatBytes,
  resolveError,
  runTracked,
  toast,
  useFeedbackStore,
} from "@shared/design-system";
import { api, isDesktopMode, nativeCommand } from "../api";
import { OperationProgress } from "../components/OperationProgress";
import {
  formatAssetSource,
  formatBackend,
  t,
  toUiLang,
  type ManagerLocale,
} from "../i18n";
import {
  extractLatestInstallOp,
  formatBackendResolution,
  formatEngineAssetSummary,
  type BackendResolutionView,
} from "../deployment-ops";
import { resolveTaskTriggerError } from "../long-task";
import { formatOperationKind, pickOperation } from "../operation-labels";
import type {
  CatalogAsset,
  DeviceInfoResponse,
  OperationItem,
  RecommendationResponse,
  RouteId,
  StatusResponse,
} from "../types";
import { PageHeader, StatusDot } from "../ui/primitives";

type CatalogRepo = {
  id: string;
  name?: string;
  description?: string;
  format?: string;
};

interface ModelsSessionCache {
  repositories: CatalogRepo[];
  selectedRepo: string;
  customRepo: string;
  backend: string;
  backendResolution: BackendResolutionView | null;
  engineAsset: CatalogAsset | null;
  catalogModels: CatalogAsset[];
  assetErrors: Record<string, string>;
  loaded: boolean;
}

const modelsSessionCache: ModelsSessionCache = {
  repositories: [],
  selectedRepo: "",
  customRepo: "",
  backend: "",
  backendResolution: null,
  engineAsset: null,
  catalogModels: [],
  assetErrors: {},
  loaded: false,
};

/** 供模型页和部署页共用的加速后端下拉选项，只列出当前操作系统支持的项。 */
export function getBackendOptions(
  locale: ManagerLocale,
  platformOrOs?: string,
): { value: string; label: string }[] {
  const os = (platformOrOs || "").toLowerCase().split("/")[0];
  const opts: { value: string; label: string }[] = [
    { value: "auto", label: formatBackend(locale, "auto") },
    { value: "cpu", label: formatBackend(locale, "cpu") },
  ];
  if (os === "darwin") {
    opts.push({ value: "metal", label: formatBackend(locale, "metal") });
  } else if (os === "windows" || os === "linux") {
    opts.push({ value: "cuda", label: formatBackend(locale, "cuda") });
  } else {
    opts.push({ value: "cuda", label: formatBackend(locale, "cuda") });
    opts.push({ value: "metal", label: formatBackend(locale, "metal") });
  }
  return opts;
}

export function ModelsPage({
  data,
  installedModels,
  deviceInfo,
  locale,
  active = true,
  onRefresh,
  onNavigate,
}: {
  data: StatusResponse;
  installedModels: CatalogAsset[];
  deviceInfo: DeviceInfoResponse | null;
  locale: ManagerLocale;
  active?: boolean;
  onRefresh: () => Promise<void>;
  onNavigate?: (route: RouteId, subPath?: string) => void;
}) {
  void active;
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const osKey = deviceInfo?.os || data.platform;

  const [selectedBackend, setSelectedBackend] = useState<string>(
    modelsSessionCache.loaded
      ? modelsSessionCache.backend || data.settings.backend || "auto"
      : data.settings.backend || "auto",
  );
  const [repositories, setRepositories] = useState<CatalogRepo[]>(
    modelsSessionCache.repositories,
  );
  const [selectedRepo, setSelectedRepo] = useState(
    modelsSessionCache.selectedRepo,
  );
  const [customRepo, setCustomRepo] = useState(modelsSessionCache.customRepo);
  const [engineAsset, setEngineAsset] = useState<CatalogAsset | null>(
    modelsSessionCache.engineAsset,
  );
  const [backendResolution, setBackendResolution] =
    useState<BackendResolutionView | null>(modelsSessionCache.backendResolution);
  const [catalogModels, setCatalogModels] = useState<CatalogAsset[]>(
    modelsSessionCache.catalogModels,
  );
  const [assetErrors, setAssetErrors] = useState<Record<string, string>>(
    modelsSessionCache.assetErrors,
  );
  const [loadingAssets, setLoadingAssets] = useState(false);
  const [recMap, setRecMap] = useState<Record<string, RecommendationResponse>>(
    {},
  );

  const activeRepo = customRepo.trim() || selectedRepo;

  // M-01 & M-25: Pass selectedBackend directly in query; surface structured error + Retry on failure
  const fetchAssets = async (
    refresh = false,
    backendArg = selectedBackend,
    repoArg = activeRepo,
    reposOverride?: CatalogRepo[],
    silent = false,
  ) => {
    setLoadingAssets(true);
    try {
      const params = new URLSearchParams();
      if (backendArg) params.set("backend", backendArg);
      if (repoArg) params.set("repository", repoArg);
      if (refresh) params.set("refresh", "1");

      const res = await api<{
        engine?: CatalogAsset;
        models?: CatalogAsset[];
        errors?: Record<string, string>;
        backend_requested?: string;
        backend_resolved?: string;
        backend_reason?: string;
        backend_gpu?: string;
      }>(`/api/v1/assets?${params.toString()}`, undefined, { silent });

      const nextEngine = res.engine || null;
      const nextModels = res.models || [];
      const nextErrors = res.errors || {};
      const nextResolution: BackendResolutionView = {
        backend_requested: res.backend_requested || backendArg || "auto",
        backend_resolved: res.backend_resolved,
        backend_reason: res.backend_reason,
        backend_gpu: res.backend_gpu,
      };
      setEngineAsset(nextEngine);
      setBackendResolution(nextResolution);
      setCatalogModels(nextModels);
      setAssetErrors(nextErrors);

      modelsSessionCache.loaded = true;
      modelsSessionCache.backend = backendArg;
      modelsSessionCache.backendResolution = nextResolution;
      modelsSessionCache.selectedRepo = repoArg === customRepo.trim() && customRepo.trim()
        ? selectedRepo
        : repoArg;
      modelsSessionCache.customRepo = customRepo;
      modelsSessionCache.engineAsset = nextEngine;
      modelsSessionCache.catalogModels = nextModels;
      modelsSessionCache.assetErrors = nextErrors;
      if (reposOverride) {
        modelsSessionCache.repositories = reposOverride;
      }

      if (refresh) {
        toast(
          en
            ? "Refreshed upstream asset list."
            : "已刷新上游可用运行时与模型列表。",
          "success",
        );
      }
    } catch (err) {
      const resolved = resolveError(err, uiLang);
      const nextErrors = { models: resolved.code || "networkError" };
      setAssetErrors(nextErrors);
      modelsSessionCache.assetErrors = nextErrors;
    } finally {
      setLoadingAssets(false);
    }
  };

  useEffect(() => {
    if (modelsSessionCache.loaded) return;
    void (async () => {
      try {
        const cat = await api<{ repositories: CatalogRepo[] }>("/api/v1/catalog", undefined, {
          silent: true,
        });
        const repos = cat.repositories || [];
        setRepositories(repos);
        const first = repos[0]?.id || "";
        setSelectedRepo(first);
        modelsSessionCache.repositories = repos;
        modelsSessionCache.selectedRepo = first;
        await fetchAssets(false, selectedBackend, first, repos, true);
      } catch {
        await fetchAssets(false, selectedBackend, "", undefined, true);
      }
    })();
  }, []);

  const evaluateFit = (asset: CatalogAsset) => {
    let budgetBytes =
      deviceInfo?.available_bytes || deviceInfo?.memory_bytes || 0;
    if (deviceInfo?.gpu_details && deviceInfo.gpu_details.length > 0) {
      let maxVram = 0;
      for (const g of deviceInfo.gpu_details) {
        if (g.total_bytes > maxVram) maxVram = g.total_bytes;
      }
      if (maxVram > budgetBytes) budgetBytes = maxVram;
    }
    if (!budgetBytes) return null;
    const baseWeight =
      asset.format === "safetensors" ? asset.size / 3 : asset.size;
    const estimated = baseWeight * 1.25 + 512 * 1024 * 1024;
    if (estimated <= budgetBytes * 0.78) {
      return {
        tone: "success" as const,
        label: t(locale, "suitable"),
        estimated,
      };
    }
    if (estimated <= budgetBytes * 1.05) {
      return {
        tone: "warning" as const,
        label: t(locale, "tight"),
        estimated,
      };
    }
    return {
      tone: "error" as const,
      label: t(locale, "unsuitable"),
      estimated,
    };
  };

  const engineInstallOp = extractLatestInstallOp(data.operations, "engine");
  const engineDownloading = engineInstallOp?.state === "running";
  const engineOpShowsError =
    engineInstallOp?.state === "failed" ||
    engineInstallOp?.state === "interrupted";
  const engineOpHasRetry =
    engineOpShowsError || engineInstallOp?.state === "cancelled";
  const importOp = pickOperation(data.operations, { kind: "import" });
  const importRunning = importOp?.state === "running";

  const goToInstances = () => {
    if (onNavigate) onNavigate("local-models", "instances");
    else window.location.hash = "#local-models/instances";
  };

  const handleCancelOp = (op: OperationItem) =>
    runTracked(
      { key: `op:cancel:${op.id}`, scope: "models", lang: uiLang },
      async () => {
        await api("/api/v1/tasks/cancel", { id: op.id });
        await onRefresh();
      },
    );

  const reportTaskError = (err: unknown) => {
    const resolved = resolveTaskTriggerError(err, uiLang);
    if (!resolved.cancelled) {
      feedbackStore.setBanner("models", {
        tone: "error",
        message: resolved.message,
        detail: resolved.detail,
      });
    }
  };

  const handleInstallEngine = () =>
    runTracked(
      { key: "models:install-engine", scope: "models", lang: uiLang },
      async () => {
        try {
          feedbackStore.clearBanner("models");
          await api("/api/v1/assets/install", {
            kind: "engine",
            id: engineAsset?.id || "",
            backend: selectedBackend,
          });
          await onRefresh();
        } catch (err) {
          reportTaskError(err);
        }
      },
    );

  const handleChangeBackend = (nextBackend: string) => {
    const prevBackend = selectedBackend;
    setSelectedBackend(nextBackend);
    modelsSessionCache.backend = nextBackend;
    void fetchAssets(false, nextBackend, activeRepo);
    void runTracked(
      { key: "models:save-backend", scope: "models", lang: uiLang },
      async () => {
        try {
          await api("/api/v1/settings", { backend: nextBackend });
          await onRefresh();
          toast(
            en
              ? `Default backend set to ${formatBackend(locale, nextBackend)}.`
              : `已切换并保存默认后端：${formatBackend(locale, nextBackend)}。`,
            "success",
            { dedupeKey: "models:backend" },
          );
        } catch (err) {
          setSelectedBackend(prevBackend);
          modelsSessionCache.backend = prevBackend;
          void fetchAssets(false, prevBackend, activeRepo);
          throw err;
        }
      },
    );
  };

  const handleInstallModel = (m: CatalogAsset) =>
    runTracked(
      { key: `models:dl:${m.id}`, scope: "models", lang: uiLang },
      async () => {
        try {
          feedbackStore.clearBanner("models");
          await api("/api/v1/assets/install", {
            kind: "model",
            id: m.id,
            repository: activeRepo,
          });
          await onRefresh();
        } catch (err) {
          reportTaskError(err);
        }
      },
    );

  const handlePreviewRecommend = (m: CatalogAsset) =>
    runTracked(
      { key: `models:rec:${m.id}`, scope: "models", lang: uiLang },
      async () => {
        const q = new URLSearchParams({
          model: m.id,
          version: m.version || "",
          size: String(m.size || 0),
          format: m.format || "gguf",
        });
        const rec = await api<RecommendationResponse>(
          `/api/v1/recommend?${q.toString()}`,
        );
        setRecMap((prev) => ({ ...prev, [m.id]: rec }));
      },
    );

  const handleSelectDefaultModel = (m: CatalogAsset) =>
    runTracked(
      { key: `models:use:${m.id}:${m.version}`, scope: "models", lang: uiLang },
      async () => {
        await api("/api/v1/settings", {
          model: m.id,
          model_version: m.version,
        });
        await onRefresh();
        toast(
          en
            ? `Set ${m.id} as default model.`
            : `已将 ${m.id} 设为默认实例模型。`,
          "success",
        );
      },
    );

  const handleDeleteModel = async (m: CatalogAsset) => {
    const ok = await confirmAction({
      message: en
        ? `Delete downloaded model weights "${m.id}" (${formatBytes(m.size, uiLang)}) from disk?`
        : `确定从磁盘删除已下载的模型权重「${m.id}」（释放约 ${formatBytes(m.size, uiLang)}）吗？`,
      danger: true,
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked(
      { key: `models:del:${m.id}:${m.version}`, scope: "models", lang: uiLang },
      async () => {
        await api("/api/v1/models/delete", {
          id: m.id,
          version: m.version,
        });
        await onRefresh();
        toast(en ? `Deleted ${m.id}.` : `已删除模型 ${m.id}。`, "success");
      },
    );
  };

  const handleImportLocal = (kind: "import-gguf" | "import-directory") =>
    runTracked(
      { key: `models:${kind}`, scope: "models", lang: uiLang },
      async () => {
        try {
          feedbackStore.clearBanner("models");
          await nativeCommand(kind);
          await onRefresh();
        } catch (err) {
          reportTaskError(err);
        }
      },
    );

  const resolutionText = formatBackendResolution(backendResolution, locale);
  const engineAssetText = formatEngineAssetSummary(engineAsset, locale, (s) =>
    formatAssetSource(locale, s),
  );
  const primaryCatalogModelId =
    catalogModels.find((m) => {
      const already = installedModels.some(
        (inM) => inM.id === m.id && inM.version === m.version,
      );
      return Boolean(m.recommended && !already);
    })?.id ||
    (!installedModels.length
      ? catalogModels.find(
          (m) =>
            !installedModels.some(
              (inM) => inM.id === m.id && inM.version === m.version,
            ),
        )?.id
      : undefined);

  return (
    <section class="panel mg-section">
      <PageHeader
        title={en ? "Models & Runtime" : "模型与运行时"}
        meta={<><Badge tone={data.settings.engine ? "success" : "neutral"}>
            {data.settings.engine
              ? `${en ? "Engine" : "引擎"}: ${data.settings.engine_version || (en ? "Ready" : "已安装")}`
              : en
                ? "Engine Not Installed"
                : "引擎未安装"}
          </Badge>
          <Badge tone="neutral">
            {en
              ? `${installedModels.length} Installed`
              : `已装 ${installedModels.length} 个模型`}
          </Badge></>}
        actions={<><Button
          size="sm"
          icon={<IconRefresh size={13} />}
          busy={loadingAssets}
          onClick={() => void fetchAssets(true, selectedBackend, activeRepo)}
        >
          {en ? "Check Releases" : "刷新上游列表"}
        </Button></>}
      />

      <FeedbackBanner scope="models" lang={uiLang} />

      <SettingGroup
        title={en ? "mistral.rs Inference Runtime" : "mistral.rs 推理运行时"}
        description={[resolutionText, engineAssetText].filter(Boolean).join(" · ") || undefined}
      >
        <SettingRow
          title={en ? "Target Acceleration Backend" : "硬件加速后端"}
          description={
            en
              ? "Changing this saves immediately as the default backend."
              : "选择后立即生效并保存为默认后端。"
          }
          controlWidth="wide"
        >
          <Select
            value={selectedBackend}
            options={getBackendOptions(locale, osKey)}
            disabled={store.isBusy("models:save-backend")}
            onValueChange={handleChangeBackend}
          />
          {selectedBackend !== data.settings.backend ? (
            <Badge tone="warning">{en ? "Unsaved" : "未保存"}</Badge>
          ) : null}
        </SettingRow>

        <div class="mg-setting-row-block">
          <SettingRow
            title={en ? "Runtime Package Actions" : "运行时安装与切换"}
            description={
              !engineOpShowsError && assetErrors.engine
                ? resolveError(assetErrors.engine, uiLang).message
                : data.settings.previous_engine
                  ? en
                    ? "Verified by SHA-256 digest with instant previous-version rollback"
                    : "下载后自动校验 SHA-256 摘要，支持一键切回上一版本"
                  : en
                    ? "Verified by SHA-256 digest"
                    : "下载后自动校验 SHA-256 摘要"
            }
          >
            <div class="actions" style={{ margin: 0 }}>
              <Button
                size="sm"
                variant={
                  data.settings.engine || engineOpHasRetry
                    ? "secondary"
                    : "primary"
                }
                icon={<IconDownload size={13} />}
                disabled={engineDownloading}
                busy={store.isBusy("models:install-engine")}
                onClick={handleInstallEngine}
              >
                {engineDownloading
                  ? en
                    ? "Downloading…"
                    : "正在下载…"
                  : data.settings.engine
                    ? en
                      ? "Update / Reinstall"
                      : "更新或重装运行时"
                    : en
                      ? "Download Runtime"
                      : "下载并安装运行时"}
              </Button>
              {data.settings.previous_engine ? (
                <Button
                  size="sm"
                  onClick={() =>
                    void runTracked(
                      { key: "models:rb-engine", scope: "models", lang: uiLang },
                      async () => {
                        await api("/api/v1/runtime/rollback", {});
                        await onRefresh();
                        toast(
                          en ? "Rolled back runtime." : "已切回上一版运行时。",
                          "success",
                        );
                      },
                    )
                  }
                >
                  {en ? "Roll Back" : "切回上一版"}
                </Button>
              ) : null}
            </div>
          </SettingRow>
          {engineInstallOp && engineInstallOp.state !== "success" ? (
            <div class="mg-setting-row-progress">
              <OperationProgress
                op={engineInstallOp}
                kindLabel={formatOperationKind("install", uiLang)}
                compact
                hideHeader
                lang={uiLang}
                busyCancel={store.isBusy(`op:cancel:${engineInstallOp.id}`)}
                busyRetry={store.isBusy("models:install-engine")}
                onCancel={
                  engineInstallOp.state === "running"
                    ? () => void handleCancelOp(engineInstallOp)
                    : undefined
                }
                onRetry={
                  engineInstallOp.state === "failed" ||
                  engineInstallOp.state === "interrupted" ||
                  engineInstallOp.state === "cancelled"
                    ? handleInstallEngine
                    : undefined
                }
              />
            </div>
          ) : null}
        </div>
      </SettingGroup>

      <SettingGroup
        title={en ? "Installed Local Models" : "已安装本地模型"}
        padded
        actions={
          isDesktopMode ? (
            <>
              <Button
                size="sm"
                icon={<IconUpload size={13} />}
                disabled={importRunning}
                busy={store.isBusy("models:import-gguf")}
                onClick={() => void handleImportLocal("import-gguf")}
              >
                {en ? "Import .gguf" : "导入 .gguf 文件"}
              </Button>
              <Button
                size="sm"
                icon={<IconUpload size={13} />}
                disabled={importRunning}
                busy={store.isBusy("models:import-directory")}
                onClick={() => void handleImportLocal("import-directory")}
              >
                {en ? "Import Folder" : "导入 safetensors 目录"}
              </Button>
            </>
          ) : undefined
        }
      >
        {importOp && importOp.state !== "success" ? (
          <div style={{ marginBottom: "12px" }}>
            <OperationProgress
              op={importOp}
              kindLabel={formatOperationKind("import", uiLang)}
              lang={uiLang}
              busyCancel={store.isBusy(`op:cancel:${importOp.id}`)}
              onCancel={
                importOp.state === "running"
                  ? () => void handleCancelOp(importOp)
                  : undefined
              }
            />
          </div>
        ) : null}
        <DataList
          items={installedModels}
          getKey={(m) => `${m.id}@${m.version}`}
          emptyMessage={
            en
              ? "No models installed yet. Choose a recommended model below to download."
              : "尚未安装本地模型，可在下方模型目录一键下载。"
          }
          lang={uiLang}
          renderItem={(m) => {
            const isDefaultSelected =
              data.settings.model === m.id &&
              (!data.settings.model_version ||
                data.settings.model_version === m.version);
            const fit = evaluateFit(m);
            return (
              <>
                <div class="list-row-main">
                  <div
                    style={{
                      display: "flex",
                      gap: "8px",
                      alignItems: "center",
                      flexWrap: "wrap",
                    }}
                  >
                    <strong>{m.id}</strong>
                    {isDefaultSelected ? (
                      <Badge tone="success">
                        {en ? "Default" : "当前默认"}
                      </Badge>
                    ) : null}
                    {fit ? <Badge tone={fit.tone}>{fit.label}</Badge> : null}
                  </div>
                  <p class="hint">
                    {[
                      formatBytes(m.size, uiLang),
                      (m.format || "gguf").toUpperCase(),
                      `${en ? "Rev" : "版本"}: ${m.version.slice(0, 10)}`,
                      formatAssetSource(locale, m.source),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <div class="actions" style={{ margin: 0 }}>
                  {!isDefaultSelected ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      busy={store.isBusy(`models:use:${m.id}:${m.version}`)}
                      onClick={() => void handleSelectDefaultModel(m)}
                    >
                      {en ? "Set Default" : "设为默认"}
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="danger"
                    icon={<IconTrash size={12} />}
                    busy={store.isBusy(`models:del:${m.id}:${m.version}`)}
                    onClick={() => void handleDeleteModel(m)}
                  >
                    {en ? "Delete" : "删除"}
                  </Button>
                </div>
              </>
            );
          }}
        />
      </SettingGroup>

      <SettingGroup
        title={en ? "Model Catalog" : "可下载模型目录（支持自定义 Hugging Face 仓库）"}
        padded
      >
        <div class="grid-2" style={{ marginBottom: "14px" }}>
          <Select
            label={en ? "Featured Repository" : "精选模型仓库"}
            value={selectedRepo}
            options={repositories.map((r) => ({
              value: r.id,
              label: r.description ? `${r.id} — ${r.description}` : r.id,
            }))}
            onValueChange={(v) => {
              setSelectedRepo(v);
              setCustomRepo("");
              void fetchAssets(false, selectedBackend, v);
            }}
          />
          <div class="model-repo-load">
            <div style={{ flex: 1, minWidth: 0 }}>
              <TextInput
                label={
                  en
                    ? "Custom Hugging Face Repo (owner/repo)"
                    : "自定义仓库（owner/repo）"
                }
                placeholder="Qwen/Qwen3-4B-GGUF"
                value={customRepo}
                onValueInput={(v) => {
                  setCustomRepo(v);
                  modelsSessionCache.customRepo = v;
                }}
              />
            </div>
            <Button
              busy={loadingAssets}
              onClick={() => void fetchAssets(true, selectedBackend, activeRepo)}
            >
              {en ? "Load" : "读取"}
            </Button>
          </div>
        </div>

        {assetErrors.models ? (
          <StateBlock
            kind="failed"
            title={en ? "Could not load model catalog" : "未能读取上游模型列表"}
            message={resolveError(assetErrors.models, uiLang).message}
            detail={assetErrors.models}
            onRetry={() => void fetchAssets(true, selectedBackend, activeRepo)}
            lang={uiLang}
          />
        ) : loadingAssets && catalogModels.length === 0 ? (
          <StateBlock
            kind="loading"
            message={
              en
                ? "Fetching repository files & SHA-256 digests…"
                : "正在读取仓库文件体积与校验摘要…"
            }
            lang={uiLang}
          />
        ) : (
          <DataList
            items={catalogModels}
            getKey={(m) => m.id}
            emptyMessage={
              en
                ? "No compatible GGUF/safetensors weights found in this repository."
                : "该仓库中未找到兼容的量化或权重文件。"
            }
            lang={uiLang}
            renderItem={(m) => {
              const alreadyInstalled = installedModels.some(
                (inM) => inM.id === m.id && inM.version === m.version,
              );
              const isDefaultSelected =
                data.settings.model === m.id &&
                (!data.settings.model_version ||
                  data.settings.model_version === m.version);
              const modelOp = extractLatestInstallOp(
                data.operations,
                "model",
                m.id,
              );
              const modelDownloading = modelOp?.state === "running";
              const isPrimaryDownload =
                !alreadyInstalled && m.id === primaryCatalogModelId;
              const fit = evaluateFit(m);
              const rec = recMap[m.id];

              return (
                <div style={{ width: "100%" }}>
                  <div class="split-head">
                    <div class="list-row-main">
                      <div
                        style={{
                          display: "flex",
                          gap: "8px",
                          alignItems: "center",
                          flexWrap: "wrap",
                        }}
                      >
                        <strong>{m.id}</strong>
                        {m.recommended ? (
                          <Badge tone="info">
                            {en ? "Recommended" : "推荐"}
                          </Badge>
                        ) : null}
                        {fit ? (
                          <Badge tone={fit.tone}>{fit.label}</Badge>
                        ) : null}
                        {alreadyInstalled ? (
                          <Badge tone="success">
                            {en ? "Installed" : "已安装"}
                          </Badge>
                        ) : null}
                      </div>
                      <p class="hint">
                        {[
                          formatBytes(m.size, uiLang),
                          (m.format || "gguf").toUpperCase(),
                          fit
                            ? `${en ? "Est. RAM/VRAM" : "预计占用"} ~${formatBytes(fit.estimated, uiLang)}`
                            : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                      {rec ? (
                        <p
                          class="hint"
                          style={{
                            color: "var(--color-accent)",
                            marginTop: "4px",
                          }}
                        >
                          {en
                            ? `Recommended ${rec.backend.toUpperCase()} · Context ${rec.tuning.context || 4096} · Est. ${formatBytes(rec.estimated_bytes, uiLang)}`
                            : `本机评估：推荐 ${rec.backend.toUpperCase()} · 上下文 ${rec.tuning.context || 4096} · 预计 ${formatBytes(rec.estimated_bytes, uiLang)}`}
                        </p>
                      ) : null}
                    </div>
                    <div class="actions" style={{ margin: 0 }}>
                      <Button
                        size="sm"
                        variant="ghost"
                        busy={store.isBusy(`models:rec:${m.id}`)}
                        onClick={() => void handlePreviewRecommend(m)}
                      >
                        {en ? "Evaluate Fit" : "评估适配"}
                      </Button>
                      <Button
                        size="sm"
                        variant={isPrimaryDownload && !modelDownloading ? "primary" : "secondary"}
                        icon={<IconDownload size={13} />}
                        disabled={modelDownloading}
                        busy={store.isBusy(`models:dl:${m.id}`)}
                        onClick={() => void handleInstallModel(m)}
                      >
                        {modelDownloading
                          ? en
                            ? "Downloading…"
                            : "下载中…"
                          : alreadyInstalled
                            ? en
                              ? "Verify / Repair"
                              : "校验重下"
                            : en
                              ? "Download"
                              : "下载"}
                      </Button>
                    </div>
                  </div>
                  {modelOp && modelOp.state !== "success" ? (
                    <OperationProgress
                      op={modelOp}
                      kindLabel={formatOperationKind("install", uiLang)}
                      compact
                      hideHeader
                      lang={uiLang}
                      busyCancel={store.isBusy(`op:cancel:${modelOp.id}`)}
                      busyRetry={store.isBusy(`models:dl:${m.id}`)}
                      onCancel={
                        modelOp.state === "running"
                          ? () => void handleCancelOp(modelOp)
                          : undefined
                      }
                      onRetry={
                        modelOp.state === "failed" ||
                        modelOp.state === "interrupted" ||
                        modelOp.state === "cancelled"
                          ? () => void handleInstallModel(m)
                          : undefined
                      }
                    />
                  ) : null}
                  {alreadyInstalled && modelOp?.state === "success" ? (
                    <div class="mg-inline-guide">
                      <StatusDot tone="ok">
                        {en ? "Installed" : "已安装"}
                      </StatusDot>
                      <span>·</span>
                      {!isDefaultSelected ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          busy={store.isBusy(`models:use:${m.id}:${m.version}`)}
                          onClick={() => void handleSelectDefaultModel(m)}
                        >
                          {en ? "Set Default" : "设为默认"}
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={goToInstances}
                      >
                        {en ? "Go to Deployments" : "去部署"}
                      </Button>
                    </div>
                  ) : null}
                </div>
              );
            }}
          />
        )}
      </SettingGroup>
    </section>
  );
}
