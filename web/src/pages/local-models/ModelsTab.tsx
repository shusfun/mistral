import { useEffect, useRef, useState } from "preact/hooks";
import {
  Button,
  FeedbackBanner,
  IconDownload,
  IconRefresh,
  IconTrash,
  IconUpload,
  feedbackStore,
  formatBytes,
  resolveError,
  runTracked,
  toast,
  useFeedbackStore,
} from "@shared/design-system";
import { api, isDesktopMode, nativeCommand } from "../../api";
import { extractLatestInstallOp } from "../../deployment-ops";
import { toUiLang, type ManagerLocale } from "../../i18n";
import { resolveTaskTriggerError } from "../../long-task";
import type {
  CatalogAsset,
  DeviceInfoResponse,
  OperationItem,
  StatusResponse,
} from "../../types";
import { DataTable, type Column } from "../../ui/data-table";
import { DangerConfirm } from "../../ui/danger-confirm";
import { FaultBanner } from "../../ui/fault-banner";
import { Menu, type MenuItem } from "../../ui/overlays";
import { EmptyState, Section, Tag } from "../../ui/primitives";
import { StatusText } from "../../ui/status-text";
import { IconFileText } from "./local-icons";
import { ActiveDownloadsSection } from "./ActiveDownloadsSection";
import { ModelDetailDialog, ModelRepoDialog } from "./ModelsDialogs";
import type { useLocalAssets } from "./assets-cache";
import { humanizeModelName } from "../../model-names";
import {
  buildRecommendReason,
  countModelUsages,
  evaluateModelFit,
  findActiveDownloadOps,
  pickPrimaryDownloadId,
  summarizeInstalledModels,
} from "./models-view";

type LocalAssetsHandle = ReturnType<typeof useLocalAssets>;

const MODEL_FIT_COL_WIDTH = "196px";
const MODEL_ACTION_COL_WIDTH = "120px";

export function ModelsTab({
  data,
  installedModels,
  deviceInfo,
  assets,
  locale,
  hidden = false,
  onRefresh,
}: {
  data: StatusResponse;
  installedModels: CatalogAsset[];
  deviceInfo: DeviceInfoResponse | null;
  assets: LocalAssetsHandle;
  locale: ManagerLocale;
  hidden?: boolean;
  onRefresh: (trace?: string) => Promise<void>;
}) {
  void hidden;
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";

  const [repoDialogOpen, setRepoDialogOpen] = useState(false);
  const [detailAsset, setDetailAsset] = useState<CatalogAsset | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CatalogAsset | null>(null);
  const samplesRef = useRef<Record<string, { startedAtMs: number; startBytes: number }>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeOps = findActiveDownloadOps(data.operations);
  const hasActiveOps = activeOps.length > 0;
  useEffect(() => {
    if (!hasActiveOps) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveOps]);

  for (const op of activeOps) {
    if (!samplesRef.current[op.id] && op.progress > 0) {
      samplesRef.current[op.id] = { startedAtMs: nowMs, startBytes: op.progress };
    }
  }

  const activeRepo = assets.customRepo.trim() || assets.selectedRepo;
  const installedSummary = summarizeInstalledModels(installedModels);
  const primaryDownloadId = pickPrimaryDownloadId(assets.catalogModels, installedModels);
  const importRunning = activeOps.some((op) => op.kind === "import");

  const reportError = (err: unknown) => {
    const resolved = resolveTaskTriggerError(err, uiLang);
    if (!resolved.cancelled) {
      feedbackStore.setBanner("models", {
        tone: "error",
        message: resolved.message,
        detail: resolved.detail,
      });
    }
  };

  const handleCancelOp = (op: OperationItem) =>
    runTracked({ key: `op:cancel:${op.id}`, scope: "models", lang: uiLang }, async () => {
      await api("/api/v1/tasks/cancel", { id: op.id });
      await onRefresh();
    });

  const handleDownloadModel = (m: CatalogAsset) =>
    runTracked({ key: `models:dl:${m.id}`, scope: "models", lang: uiLang }, async () => {
      try {
        feedbackStore.clearBanner("models");
        await api("/api/v1/assets/install", {
          kind: "model",
          id: m.id,
          repository: m.repository || activeRepo,
        });
        await onRefresh();
      } catch (err) {
        reportError(err);
      }
    });

  const handleSetDefault = (m: CatalogAsset) =>
    runTracked(
      { key: `models:use:${m.id}:${m.version}`, scope: "models", lang: uiLang },
      async () => {
        await api("/api/v1/settings", { model: m.id, model_version: m.version });
        await onRefresh();
        toast(
          en
            ? `Set ${humanizeModelName(m.id, uiLang)} as default.`
            : `已将 ${humanizeModelName(m.id, uiLang)} 设为默认模型。`,
          "success",
        );
      },
    );

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const m = deleteTarget;
    await runTracked(
      { key: `models:del:${m.id}:${m.version}`, scope: "models", lang: uiLang },
      async () => {
        await api("/api/v1/models/delete", { id: m.id, version: m.version });
        setDeleteTarget(null);
        await onRefresh();
        toast(
          en
            ? `Deleted ${humanizeModelName(m.id, uiLang)}.`
            : `已删除 ${humanizeModelName(m.id, uiLang)}。`,
          "success",
        );
      },
    );
  };

  const handleImport = (kind: "import-gguf" | "import-directory") =>
    runTracked({ key: `models:${kind}`, scope: "models", lang: uiLang }, async () => {
      try {
        feedbackStore.clearBanner("models");
        await nativeCommand(kind);
        await onRefresh();
      } catch (err) {
        reportError(err);
      }
    });

  const installedMenuItems: MenuItem[] = isDesktopMode
    ? [
        {
          key: "import-gguf",
          label: en ? "Import .gguf file" : "导入 .gguf 文件",
          icon: <IconUpload size={14} />,
          disabled: importRunning,
          onSelect: () => void handleImport("import-gguf"),
        },
        {
          key: "import-dir",
          label: en ? "Import safetensors folder" : "导入 safetensors 目录",
          icon: <IconUpload size={14} />,
          disabled: importRunning,
          onSelect: () => void handleImport("import-directory"),
        },
      ]
    : [];

  const installedColumns: Column<CatalogAsset>[] = [
    {
      key: "name",
      header: en ? "Model" : "模型",
      priority: "primary",
      render: (m) => {
        const usedBy = countModelUsages(m, data.deployments);
        const isDefault =
          data.settings.model === m.id &&
          (!data.settings.model_version || data.settings.model_version === m.version);
        return (
          <div class="lm-cell-stack">
            <div class="lm-inline-row">
              <strong class="lm-cell-title">{humanizeModelName(m.id, uiLang)}</strong>
              {isDefault ? <Tag tone="accent">{en ? "Default" : "默认"}</Tag> : null}
            </div>
            <span class="lm-cell-sub">
              {[
                formatBytes(m.size, uiLang),
                usedBy > 0
                  ? en
                    ? `Used by ${usedBy} instance(s)`
                    : `被 ${usedBy} 个实例使用`
                  : en
                    ? "Unused"
                    : "未被使用",
              ].join(" · ")}
            </span>
          </div>
        );
      },
    },
    {
      key: "fit",
      header: en ? "Fit" : "适配",
      priority: "secondary",
      width: MODEL_FIT_COL_WIDTH,
      render: (m) => {
        const fit = evaluateModelFit(m, deviceInfo, assets.backend, locale);
        if (!fit) return <StatusText state="unknown" label={en ? "Unknown" : "未知"} lang={uiLang} />;
        return (
          <div class="lm-cell-stack">
            <StatusText state={fit.state} label={fit.label} lang={uiLang} />
            <span class="lm-cell-sub">
              {en
                ? `Est. ${fit.memoryKind === "vram" ? "VRAM" : "RAM"} ${formatBytes(fit.estimated, uiLang)}`
                : `预计占用${fit.memoryKind === "vram" ? "显存" : "内存"} ${formatBytes(fit.estimated, uiLang)}`}
            </span>
          </div>
        );
      },
    },
    {
      key: "action",
      header: en ? "Action" : "操作",
      align: "end",
      priority: "primary",
      width: MODEL_ACTION_COL_WIDTH,
      render: (m) => {
        const isDefault =
          data.settings.model === m.id &&
          (!data.settings.model_version || data.settings.model_version === m.version);
        if (isDefault) return null;
        return (
          <Button
            size="sm"
            variant="secondary"
            busy={store.isBusy(`models:use:${m.id}:${m.version}`)}
            onClick={() => void handleSetDefault(m)}
          >
            {en ? "Set default" : "设为默认"}
          </Button>
        );
      },
    },
  ];

  const catalogColumns: Column<CatalogAsset>[] = [
    {
      key: "name",
      header: en ? "Model" : "模型",
      priority: "primary",
      render: (m) => {
        const fit = evaluateModelFit(m, deviceInfo, assets.backend, locale);
        const recReason = buildRecommendReason(m, fit, uiLang);
        return (
          <div class="lm-cell-stack">
            <div class="lm-inline-row">
              <strong class="lm-cell-title">{humanizeModelName(m.id, uiLang)}</strong>
              {m.recommended ? <Tag tone="accent">{en ? "Recommended" : "推荐"}</Tag> : null}
            </div>
            <span class="lm-cell-sub">
              {[formatBytes(m.size, uiLang), recReason].filter(Boolean).join(" · ")}
            </span>
          </div>
        );
      },
    },
    {
      key: "fit",
      header: en ? "Fit" : "适配",
      priority: "secondary",
      width: MODEL_FIT_COL_WIDTH,
      render: (m) => {
        const fit = evaluateModelFit(m, deviceInfo, assets.backend, locale);
        if (!fit) return <StatusText state="unknown" label={en ? "Unknown" : "未知"} lang={uiLang} />;
        return (
          <div class="lm-cell-stack">
            <StatusText state={fit.state} label={fit.label} lang={uiLang} />
            <span class="lm-cell-sub">
              {en
                ? `Est. ${fit.memoryKind === "vram" ? "VRAM" : "RAM"} ${formatBytes(fit.estimated, uiLang)}`
                : `预计占用${fit.memoryKind === "vram" ? "显存" : "内存"} ${formatBytes(fit.estimated, uiLang)}`}
            </span>
          </div>
        );
      },
    },
    {
      key: "action",
      header: en ? "Action" : "操作",
      align: "end",
      priority: "primary",
      width: MODEL_ACTION_COL_WIDTH,
      render: (m) => {
        const alreadyInstalled = installedModels.some(
          (im) => im.id === m.id && im.version === m.version,
        );
        const op = extractLatestInstallOp(data.operations, "model", m.id);
        const downloading = op?.state === "running";
        const isPrimary = !alreadyInstalled && m.id === primaryDownloadId && !downloading;
        if (alreadyInstalled) {
          return <StatusText state="ok" label={en ? "Installed" : "已安装"} lang={uiLang} />;
        }
        return (
          <Button
            size="sm"
            variant={isPrimary ? "primary" : "secondary"}
            icon={<IconDownload size={13} />}
            disabled={downloading}
            busy={store.isBusy(`models:dl:${m.id}`)}
            onClick={() => void handleDownloadModel(m)}
          >
            {downloading ? (en ? "Downloading…" : "下载中…") : en ? "Download" : "下载"}
          </Button>
        );
      },
    },
  ];

  const installedRowMenu = (m: CatalogAsset): MenuItem[] => [
    {
      key: "detail",
      label: en ? "Details" : "详情",
      icon: <IconFileText size={14} />,
      onSelect: () => setDetailAsset(m),
    },
    {
      key: "verify",
      label: en ? "Verify & re-download" : "校验重下",
      icon: <IconRefresh size={14} />,
      onSelect: () => void handleDownloadModel(m),
    },
    {
      key: "delete",
      label: en ? "Delete" : "删除",
      icon: <IconTrash size={14} />,
      danger: true,
      onSelect: () => setDeleteTarget(m),
    },
  ];

  const catalogRowMenu = (m: CatalogAsset): MenuItem[] => {
    const installed = installedModels.find(
      (im) => im.id === m.id && im.version === m.version,
    );
    const items: MenuItem[] = [
      {
        key: "detail",
        label: en ? "Details" : "详情",
        icon: <IconFileText size={14} />,
        onSelect: () => setDetailAsset(m),
      },
    ];
    if (installed) {
      items.push(
        {
          key: "verify",
          label: en ? "Verify & re-download" : "校验重下",
          icon: <IconRefresh size={14} />,
          onSelect: () => void handleDownloadModel(m),
        },
        {
          key: "delete",
          label: en ? "Delete" : "删除",
          icon: <IconTrash size={14} />,
          danger: true,
          onSelect: () => setDeleteTarget(installed),
        },
      );
    }
    return items;
  };

  return (
    <div class="lm-tab-stack">
      <FeedbackBanner scope="models" lang={uiLang} />

      <Section
        title={
          en
            ? `Installed ${installedSummary.count} · ${formatBytes(installedSummary.totalBytes, uiLang)}`
            : `已安装 ${installedSummary.count} 个 · 占用 ${formatBytes(installedSummary.totalBytes, uiLang)}`
        }
        flush
        actions={
          installedMenuItems.length > 0 ? (
            <Menu label={en ? "Import local model" : "导入本地模型"} items={installedMenuItems} />
          ) : undefined
        }
      >
        <DataTable
          columns={installedColumns}
          rows={installedModels}
          rowKey={(m) => `${m.id}@${m.version}`}
          label={en ? "Installed models" : "已安装模型"}
          fixedLayout
          rowMenu={installedRowMenu}
          empty={
            <EmptyState
              compact
              title={en ? "No local models installed" : "尚未安装本地模型"}
            >
              {en
                ? "Download a recommended model below to run translations locally."
                : "在下方「推荐下载」中选一个模型即可开始本地翻译。"}
            </EmptyState>
          }
        />
      </Section>

      <ActiveDownloadsSection
        ops={activeOps}
        samples={samplesRef.current}
        nowMs={nowMs}
        uiLang={uiLang}
        onCancel={(op) => void handleCancelOp(op)}
      />

      <Section
        title={en ? "Recommended downloads" : "推荐下载"}
        flush
        actions={
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setRepoDialogOpen(true)}
          >
            {en ? "Add from Hugging Face ›" : "从 Hugging Face 仓库添加 ›"}
          </Button>
        }
      >
        {assets.assetErrors.models ? (
          <div class="lm-section-pad">
            <FaultBanner
              reason={resolveError(assets.assetErrors.models, uiLang).message}
              impact={
                en
                  ? "Could not load models from the selected repository."
                  : "未能读取所选仓库的模型列表。"
              }
              action={{
                label: en ? "Retry" : "重试",
                onClick: () =>
                  void assets.fetchAssets({ refresh: true, repository: activeRepo }),
              }}
            />
          </div>
        ) : null}
        <DataTable
          columns={catalogColumns}
          rows={assets.catalogModels}
          rowKey={(m) => `${m.id}@${m.version}`}
          label={en ? "Recommended models" : "推荐下载模型"}
          fixedLayout
          rowMenu={catalogRowMenu}
          empty={
            <EmptyState compact title={en ? "No compatible models found" : "未找到兼容的模型"}>
              {en
                ? "Try another Hugging Face repository."
                : "可点击右上角切换或输入其他 Hugging Face 仓库。"}
            </EmptyState>
          }
        />
      </Section>

      <ModelRepoDialog
        open={repoDialogOpen}
        assets={assets}
        activeRepo={activeRepo}
        uiLang={uiLang}
        onClose={() => setRepoDialogOpen(false)}
      />

      <ModelDetailDialog
        asset={detailAsset}
        activeRepo={activeRepo}
        uiLang={uiLang}
        onClose={() => setDetailAsset(null)}
      />

      <DangerConfirm
        open={Boolean(deleteTarget)}
        level="single"
        title={en ? "Delete model" : "删除模型"}
        confirmLabel={en ? "Delete" : "删除"}
        target={deleteTarget ? humanizeModelName(deleteTarget.id, uiLang) : undefined}
        footprint={deleteTarget ? formatBytes(deleteTarget.size, uiLang) : undefined}
        recoverable={false}
        busy={
          deleteTarget
            ? store.isBusy(`models:del:${deleteTarget.id}:${deleteTarget.version}`)
            : false
        }
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteTarget(null)}
        lang={uiLang}
      />
    </div>
  );
}
