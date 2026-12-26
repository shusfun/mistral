import { useState } from "preact/hooks";
import {
  Button,
  FeedbackBanner,
  IconExternalLink,
  IconPlay,
  IconRefresh,
  IconSettings,
  IconSquare,
  IconTrash,
  confirmAction,
  feedbackStore,
  runTracked,
  toast,
  useFeedbackStore,
} from "@shared/design-system";
import { api, isDesktopMode, nativeCommand } from "../../api";
import {
  getDeploymentDisplayName,
  pickDeploymentFallbackOp,
  pickDeploymentPrepareOp,
} from "../../deployment-ops";
import { formatRuntimeState, toUiLang, type ManagerLocale } from "../../i18n";
import { resolveTaskTriggerError } from "../../long-task";
import type {
  CatalogAsset,
  DeploymentView,
  OperationItem,
  RouteId,
  StatusResponse,
} from "../../types";
import { DataTable, type Column } from "../../ui/data-table";
import { DangerConfirm } from "../../ui/danger-confirm";
import { IconFileText, IconFlask, IconRotateLeft } from "./local-icons";
import type { MenuItem } from "../../ui/overlays";
import { EmptyState, IconButton, Section } from "../../ui/primitives";
import { StatusText } from "../../ui/status-text";
import { InstanceExpandedRow } from "./InstanceExpandedRow";
import {
  formatInstanceFootprintCell,
  formatInstancePortCell,
  formatInstanceSubtitle,
  instancePrimaryAction,
  instancePrimaryActionLabel,
  instanceStatusView,
  isInstanceBusyState,
} from "./instances-view";

export function InstancesTab({
  data,
  installedModels,
  locale,
  onRefresh,
  onNavigate,
  onOpenCreate,
  onOpenEdit,
}: {
  data: StatusResponse;
  installedModels: CatalogAsset[];
  locale: ManagerLocale;
  onRefresh: (trace?: string) => Promise<void>;
  onNavigate: (route: RouteId, subPath?: string) => void;
  onOpenCreate: () => void;
  onOpenEdit: (dep: DeploymentView) => void;
}) {
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const hasEngine = Boolean(data.settings.engine);
  const runtimeReady = Boolean(data.settings.engine && data.model_revision);

  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [engineLogs, setEngineLogs] = useState<Record<string, string>>({});
  const [testResults, setTestResults] = useState<
    Record<string, { latencyMs: number; sample: string }>
  >({});
  const [deleteTarget, setDeleteTarget] = useState<DeploymentView | null>(null);

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const ensureExpanded = (id: string) => {
    setExpandedIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  };

  const handleCancelOp = (op: OperationItem) =>
    runTracked({ key: `op:cancel:${op.id}`, scope: "deployments", lang: uiLang }, async () => {
      await api("/api/v1/tasks/cancel", { id: op.id });
      await onRefresh();
    });

  const handleRetryPrepare = (op: OperationItem) =>
    runTracked({ key: `op:retry:${op.id}`, scope: "deployments", lang: uiLang }, async () => {
      if (!op.prepare) return;
      try {
        feedbackStore.clearBanner("deployments");
        await api("/api/v1/deployments/prepare", op.prepare);
        await onRefresh();
      } catch (err) {
        const resolved = resolveTaskTriggerError(err, uiLang);
        if (!resolved.cancelled) {
          feedbackStore.setBanner("deployments", {
            tone: "error",
            message: resolved.message,
            detail: resolved.detail,
          });
        }
      }
    });

  const handleRuntime = (
    d: DeploymentView,
    action: "start" | "stop" | "restart" | "fallback-cpu",
  ) =>
    runTracked(
      { key: `dep:${d.id}:${action}`, scope: "deployments", lang: uiLang },
      async () => {
        try {
          feedbackStore.clearBanner("deployments");
          if (action === "fallback-cpu") {
            await api("/api/v1/runtime/fallback-cpu", { id: d.default ? "" : d.id });
          } else {
            const q = d.default ? "" : `?model=${encodeURIComponent(d.id)}`;
            await api(`/api/v1/runtime/${action}${q}`, {});
          }
          if (action === "start" || action === "restart") {
            setTestResults((prev) => {
              const copy = { ...prev };
              delete copy[d.id];
              return copy;
            });
          }
          await onRefresh();
        } catch (err) {
          const resolved = resolveTaskTriggerError(err, uiLang);
          if (!resolved.cancelled) {
            feedbackStore.setBanner("deployments", {
              tone: "error",
              message: resolved.message,
              detail: resolved.detail,
            });
          }
        }
      },
    );

  const handleTest = (d: DeploymentView) =>
    runTracked({ key: `dep:${d.id}:test`, scope: "deployments", lang: uiLang }, async () => {
      const started = performance.now();
      const res = await api<{ segments: { translation?: string }[] }>("/api/v1/translate", {
        text: "Fast local translation.",
        routing: "local-only",
        model: d.default ? "" : d.id,
        target_lang: "zh-CN",
      });
      const latencyMs = Math.round(performance.now() - started);
      const sample = res.segments?.[0]?.translation || "OK";
      setTestResults((prev) => ({ ...prev, [d.id]: { latencyMs, sample } }));
      ensureExpanded(d.id);
      toast(
        en
          ? `${d.id} responded in ${latencyMs} ms: ${sample}`
          : `实例 ${d.id} 测试通过（${latencyMs} ms）：${sample}`,
        "success",
      );
      await onRefresh();
    });

  const handleLoadLogs = (d: DeploymentView) =>
    runTracked({ key: `dep:${d.id}:logs`, scope: "deployments", lang: uiLang }, async () => {
      ensureExpanded(d.id);
      const q = d.default ? "" : `?id=${encodeURIComponent(d.id)}`;
      const res = await api<{ logs: string }>(`/api/v1/deployments/logs${q}`);
      setEngineLogs((prev) => ({
        ...prev,
        [d.id]: res.logs || (en ? "(No engine output yet)" : "（暂无引擎运行输出）"),
      }));
    });

  const handleRollback = async (d: DeploymentView) => {
    if (!d.previous_model) return;
    const ok = await confirmAction({
      message: en
        ? `Roll "${getDeploymentDisplayName(d, en)}" back to model "${d.previous_model}"?`
        : `确定将「${getDeploymentDisplayName(d, en)}」回滚到上一版模型「${d.previous_model}」吗？`,
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked(
      { key: `dep:${d.id}:rollback`, scope: "deployments", lang: uiLang },
      async () => {
        if (d.default) {
          await api("/api/v1/models/rollback", {});
        } else {
          await api("/api/v1/deployments/rollback", { id: d.id });
        }
        await onRefresh();
        toast(en ? "Rolled back to previous model." : "已回滚到上一版模型。", "success");
      },
    );
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const d = deleteTarget;
    await runTracked(
      { key: `dep:${d.id}:delete`, scope: "deployments", lang: uiLang },
      async () => {
        await api("/api/v1/deployments/delete", { id: d.id });
        setDeleteTarget(null);
        await onRefresh();
        toast(
          en ? `Deleted instance ${d.id}.` : `已删除实例 ${d.id}。`,
          "success",
        );
      },
    );
  };

  const openWebUI = async (d: DeploymentView) => {
    const target = d.default ? "" : d.id;
    if (isDesktopMode) {
      await nativeCommand("open-ui", target);
    } else {
      window.open(
        target ? `/ui?instance=${encodeURIComponent(target)}` : "/ui",
        "_blank",
        "noopener,noreferrer",
      );
    }
  };

  const columns: Column<DeploymentView>[] = [
    {
      key: "instance",
      header: en ? "Instance" : "实例",
      priority: "primary",
      width: "180px",
      render: (d) => (
        <div class="lm-cell-stack">
          <strong class="lm-cell-title">{getDeploymentDisplayName(d, en)}</strong>
          <span class="lm-cell-sub">{formatInstanceSubtitle(d, locale)}</span>
        </div>
      ),
    },
    {
      key: "status",
      header: en ? "Status" : "状态",
      priority: "primary",
      render: (d) => {
        const prepOp = pickDeploymentPrepareOp(data.operations, d);
        const fallbackOp = pickDeploymentFallbackOp(data.operations, d);
        const view = instanceStatusView(d, {
          locale,
          runtimeReady,
          hasEngine,
          prepOp,
          fallbackOp,
        });
        return (
          <div class="lm-cell-stack">
            <StatusText state={view.state} label={view.label} lang={uiLang} />
            {view.detail || view.needsModelLink ? (
              <span class="lm-cell-sub lm-status-detail" title={view.detail || undefined}>
                {view.detail}
                {view.needsModelLink ? (
                  <>
                    {" · "}
                    <Button
                      size="sm"
                      variant="ghost"
                      class="lm-inline-link"
                      onClick={(e) => {
                        e.stopPropagation();
                        onNavigate("local-models", "models");
                      }}
                    >
                      {en ? "Get in Model Library" : "去模型库下载"}
                    </Button>
                  </>
                ) : null}
              </span>
            ) : null}
          </div>
        );
      },
    },
    {
      key: "footprint",
      header: en ? "Footprint" : "占用",
      priority: "secondary",
      width: "156px",
      render: (d) => {
        const cell = formatInstanceFootprintCell(d, installedModels, uiLang);
        return (
          <span class={cell.missing ? "ui-num ui-muted" : "ui-num"} title={cell.title}>
            {cell.text}
          </span>
        );
      },
    },
    {
      key: "port",
      header: en ? "Port" : "端口",
      priority: "secondary",
      width: "76px",
      render: (d) => {
        const cell = formatInstancePortCell(d, uiLang);
        return (
          <span class={cell.missing ? "ui-mono ui-muted" : "ui-mono ui-num"} title={cell.title}>
            {cell.text}
          </span>
        );
      },
    },
    {
      key: "actions",
      header: en ? "Actions" : "操作",
      align: "end",
      priority: "primary",
      width: "168px",
      render: (d) => {
        const prepOp = pickDeploymentPrepareOp(data.operations, d);
        const fallbackOp = pickDeploymentFallbackOp(data.operations, d);
        const prepRunning = prepOp?.state === "running";
        const fallbackRunning = fallbackOp?.state === "running";
        const action = instancePrimaryAction(d, {
          runtimeReady,
          prepRunning,
        });
        const label = instancePrimaryActionLabel(action, uiLang);
        const busyAction =
          fallbackRunning ||
          store.isBusy(`dep:${d.id}:start`) ||
          store.isBusy(`dep:${d.id}:stop`);

        const handlePrimary = () => {
          if (action === "get-model") {
            onNavigate("local-models", "models");
            return;
          }
          if (action === "reason") {
            toggleExpand(d.id);
            return;
          }
          if (action === "abort" || action === "stop") {
            void handleRuntime(d, "stop");
            return;
          }
          void handleRuntime(d, "start");
        };

        return (
          <div class="lm-row-actions">
            <Button
              size="sm"
              variant="secondary"
              busy={busyAction}
              icon={
                action === "start" ? (
                  <IconPlay size={12} />
                ) : action === "stop" || action === "abort" ? (
                  <IconSquare size={12} />
                ) : undefined
              }
              onClick={handlePrimary}
            >
              {label}
            </Button>
            <IconButton
              label={en ? "Configure" : "配置"}
              icon={<IconSettings size={15} />}
              onClick={() => onOpenEdit(d)}
            />
          </div>
        );
      },
    },
  ];

  const buildRowMenu = (d: DeploymentView): MenuItem[] => {
    const isRunning = d.status.state === "running";
    const busyNow = isInstanceBusyState(d);
    const items: MenuItem[] = [
      {
        key: "test",
        label: en ? "Test" : "测试",
        icon: <IconFlask size={14} />,
        disabled: !runtimeReady || d.status.state === "starting" || d.status.state === "loading",
        onSelect: () => void handleTest(d),
      },
    ];
    if (isRunning) {
      items.push(
        {
          key: "webui",
          label: en ? "Open WebUI" : "打开 WebUI",
          icon: <IconExternalLink size={14} />,
          onSelect: () => void openWebUI(d),
        },
        {
          key: "restart",
          label: en ? "Restart" : "重启",
          icon: <IconRefresh size={14} />,
          disabled: store.isBusy(`dep:${d.id}:restart`),
          onSelect: () => void handleRuntime(d, "restart"),
        },
      );
    }
    items.push({
      key: "logs",
      label: en ? "View logs" : "查看日志",
      icon: <IconFileText size={14} />,
      onSelect: () => void handleLoadLogs(d),
    });
    if (d.previous_model) {
      items.push({
        key: "rollback",
        label: en ? "Roll back to previous model" : "回滚到上一版模型",
        icon: <IconRotateLeft size={14} />,
        disabled: busyNow || store.isBusy(`dep:${d.id}:rollback`),
        onSelect: () => void handleRollback(d),
      });
    }
    if (!d.default) {
      items.push({
        key: "delete",
        label: busyNow
          ? en
            ? "Delete (stop first)"
            : "删除（请先停止）"
          : en
            ? "Delete"
            : "删除",
        icon: <IconTrash size={14} />,
        danger: true,
        disabled: busyNow || store.isBusy(`dep:${d.id}:delete`),
        onSelect: () => setDeleteTarget(d),
      });
    }
    return items;
  };

  return (
    <div class="lm-tab-stack">
      <FeedbackBanner scope="deployments" lang={uiLang} />

      <Section flush>
        <DataTable
          columns={columns}
          rows={data.deployments}
          rowKey={(d) => d.id}
          label={en ? "Local model instances" : "本地模型实例"}
          fixedLayout
          wrapClassName="lm-instances-table"
          search={{
            placeholder: en ? "Search instance, model, or backend…" : "搜索实例、模型或后端…",
            match: (d, needle) =>
              d.id.toLowerCase().includes(needle) ||
              (d.model || "").toLowerCase().includes(needle) ||
              (d.backend || "").toLowerCase().includes(needle),
          }}
          filters={[
            { key: "running", label: formatRuntimeState(locale, "running"), test: (d) => d.status.state === "running" },
            { key: "stopped", label: formatRuntimeState(locale, "stopped"), test: (d) => d.status.state === "stopped" },
            {
              key: "fault",
              label: en ? "Fault" : "故障",
              test: (d) => d.status.state === "failed" || d.status.state === "cooldown",
            },
          ]}
          rowMenu={buildRowMenu}
          isExpanded={(d) => {
            const prepOp = pickDeploymentPrepareOp(data.operations, d);
            const fallbackOp = pickDeploymentFallbackOp(data.operations, d);
            return (
              expandedIds.has(d.id) ||
              prepOp?.state === "running" ||
              fallbackOp?.state === "running"
            );
          }}
          renderExpanded={(d) => (
            <InstanceExpandedRow
              dep={d}
              prepOp={pickDeploymentPrepareOp(data.operations, d)}
              fallbackOp={pickDeploymentFallbackOp(data.operations, d)}
              runtimeReady={runtimeReady}
              sample={testResults[d.id]}
              logs={engineLogs[d.id]}
              uiLang={uiLang}
              onCancelOp={(op) => void handleCancelOp(op)}
              onRetryPrepare={(op) => void handleRetryPrepare(op)}
              onFallbackCpu={(dep) => void handleRuntime(dep, "fallback-cpu")}
            />
          )}
          empty={
            <EmptyState
              title={en ? "No local model instances" : "还没有本地模型实例"}
              action={
                <Button variant="primary" size="sm" onClick={onOpenCreate}>
                  {en ? "New instance" : "新建实例"}
                </Button>
              }
            >
              {en
                ? "Create an instance to run a downloaded translation model on this device."
                : "创建实例后即可在本机运行已下载的翻译模型。"}
            </EmptyState>
          }
        />
      </Section>

      <DangerConfirm
        open={Boolean(deleteTarget)}
        level="single"
        title={en ? "Delete instance" : "删除实例"}
        confirmLabel={en ? "Delete" : "删除"}
        target={deleteTarget ? getDeploymentDisplayName(deleteTarget, en) : undefined}
        recoverable={false}
        busy={deleteTarget ? store.isBusy(`dep:${deleteTarget.id}:delete`) : false}
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteTarget(null)}
        lang={uiLang}
      />
    </div>
  );
}
