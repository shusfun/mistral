import {
  Button,
  IconListChecks,
  IconRefresh,
  IconSquare,
  feedbackStore,
  runTracked,
  useFeedbackStore,
} from "@shared/design-system";
import { api, isDesktopMode, nativeCommand } from "../../api";
import { OperationProgress } from "../../components/OperationProgress";
import { toUiLang, type ManagerLocale } from "../../i18n";
import {
  canRetryOperation,
  findConflictingRunningOp,
  formatConflictMessage,
  resolveTaskTriggerError,
} from "../../long-task";
import { formatOperationKind, formatOperationTitle } from "../../operation-labels";
import type { OperationItem, RouteId } from "../../types";
import { DataTable, type Column } from "../../ui/data-table";
import { EmptyState } from "../../ui/primitives";
import { StatusText } from "../../ui/status-text";
import {
  formatTaskDuration,
  formatTaskStart,
  formatTaskSummary,
  isActiveTaskState,
  isDoneTaskState,
  isFailedTaskState,
  matchesTaskSearch,
  sortOperationsByStartDesc,
  taskStatusView,
  taskTargetDestination,
} from "./tasks-view";

export function TasksTab({
  operations,
  locale,
  onRefresh,
  onNavigate,
}: {
  operations: readonly OperationItem[];
  locale: ManagerLocale;
  onRefresh: () => Promise<void>;
  onNavigate: (route: RouteId, subPath?: string) => void;
}) {
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const sorted = sortOperationsByStartDesc(operations);

  const handleCancelOp = (op: OperationItem) =>
    runTracked(
      { key: `op:cancel:${op.id}`, scope: "tasks", lang: uiLang },
      async () => {
        feedbackStore.clearBanner("tasks");
        await api("/api/v1/tasks/cancel", { id: op.id });
        await onRefresh();
      },
    );

  const handleRetryOp = (op: OperationItem) =>
    runTracked(
      { key: `op:retry:${op.id}`, scope: "tasks", lang: uiLang },
      async () => {
        try {
          feedbackStore.clearBanner("tasks");
          if (op.kind === "prepare" && op.prepare) {
            await api("/api/v1/deployments/prepare", op.prepare);
          } else if (op.kind === "fallback_cpu") {
            await api("/api/v1/runtime/fallback-cpu", {
              id: op.deployment_id || "",
            });
          } else if (op.kind === "ocr_install") {
            await api(
              "/api/v1/ocr/install",
              op.source === "translate" || op.source === "settings"
                ? { source: op.source }
                : {},
            );
          } else if (op.kind === "install" && op.asset_kind) {
            await api("/api/v1/assets/install", {
              kind: op.asset_kind,
              id: op.asset_id || "",
              repository: op.repository || "",
            });
          } else if (op.kind === "update") {
            if (isDesktopMode) {
              await nativeCommand("update", JSON.stringify({ force: false }));
            } else {
              await api("/api/v1/update/install", { force: false });
            }
          }
          await onRefresh();
        } catch (err) {
          const resolved = resolveTaskTriggerError(err, uiLang);
          if (!resolved.cancelled) {
            feedbackStore.setBanner("tasks", {
              tone: "error",
              message: resolved.message,
              detail: resolved.detail,
            });
          }
        }
      },
    );

  const columns: Column<OperationItem>[] = [
    {
      key: "task",
      header: en ? "Task" : "任务",
      priority: "primary",
      render: (op) => (
        <div class="tl-task-cell">
          <div class="tl-task-title">{formatOperationTitle(op, uiLang)}</div>
          <div class="tl-task-sub">{formatTaskSummary(op, uiLang)}</div>
        </div>
      ),
    },
    {
      key: "status",
      header: en ? "Status" : "状态",
      priority: "primary",
      width: "148px",
      render: (op) => {
        const view = taskStatusView(op, uiLang);
        return <StatusText state={view.state} label={view.label} lang={uiLang} />;
      },
    },
    {
      key: "started",
      header: en ? "Started" : "开始",
      priority: "secondary",
      width: "112px",
      render: (op) => {
        const start = formatTaskStart(op, uiLang);
        return (
          <span class="tl-muted tl-nowrap" title={start.title}>
            {start.text}
          </span>
        );
      },
    },
    {
      key: "duration",
      header: en ? "Duration" : "耗时",
      priority: "secondary",
      width: "92px",
      render: (op) => (
        <span class="tl-muted tl-nowrap">{formatTaskDuration(op, uiLang)}</span>
      ),
    },
    {
      key: "actions",
      header: en ? "Actions" : "操作",
      align: "end",
      width: "212px",
      render: (op) => {
        if (op.state === "success") return null;
        if (op.state === "running") {
          return (
            <div class="tl-row-actions">
              <Button
                size="sm"
                variant="secondary"
                icon={<IconSquare size={12} />}
                busy={store.isBusy(`op:cancel:${op.id}`)}
                onClick={() => void handleCancelOp(op)}
              >
                {en ? "Cancel" : "取消"}
              </Button>
            </div>
          );
        }
        if (op.state === "failed" || op.state === "interrupted") {
          const retryable = canRetryOperation(op);
          const conflict = retryable ? findConflictingRunningOp(op, sorted) : undefined;
          const target = taskTargetDestination(op, uiLang);
          return (
            <div class="tl-row-actions">
              {retryable ? (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<IconRefresh size={13} />}
                  busy={store.isBusy(`op:retry:${op.id}`)}
                  disabled={Boolean(conflict)}
                  title={
                    conflict ? formatConflictMessage(conflict.kind, uiLang) : undefined
                  }
                  onClick={() => void handleRetryOp(op)}
                >
                  {en ? "Retry" : "重试"}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => onNavigate(target.route, target.subPath)}
              >
                {target.label}
              </Button>
            </div>
          );
        }
        if (op.state === "pending_restart") {
          const target = taskTargetDestination(op, uiLang);
          return (
            <div class="tl-row-actions">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => onNavigate(target.route, target.subPath)}
              >
                {target.label}
              </Button>
            </div>
          );
        }
        return null;
      },
    },
  ];

  const filters = [
    {
      key: "running",
      label: en ? "In progress" : "进行中",
      test: (op: OperationItem) => isActiveTaskState(op.state),
    },
    {
      key: "failed",
      label: en ? "Failed" : "失败",
      test: (op: OperationItem) => isFailedTaskState(op.state),
    },
    {
      key: "done",
      label: en ? "Completed" : "已完成",
      test: (op: OperationItem) => isDoneTaskState(op.state),
    },
  ];

  return (
    <DataTable
      columns={columns}
      rows={sorted}
      rowKey={(op) => op.id}
      label={en ? "Background tasks" : "后台任务列表"}
      controlsThreshold={1}
      filters={filters}
      search={{
        placeholder: en ? "Search tasks" : "搜索任务名称",
        match: (op, needle) => matchesTaskSearch(op, needle, uiLang),
      }}
      pageSize={20}
      rowClassName={(op) => (isFailedTaskState(op.state) ? "tl-row-fault" : undefined)}
      isExpanded={(op) => op.state === "running"}
      renderExpanded={(op) => (
        <div class="tl-expanded-progress">
          <OperationProgress
            op={op}
            kindLabel={formatOperationKind(op.kind, uiLang)}
            compact
            hideHeader
            lang={uiLang}
          />
        </div>
      )}
      empty={
        sorted.length === 0 ? (
          <EmptyState
            compact
            icon={<IconListChecks size={20} />}
            title={en ? "No tasks yet" : "还没有任务记录"}
            action={
              <Button
                size="sm"
                variant="secondary"
                onClick={() => onNavigate("local-models", "models")}
              >
                {en ? "Browse models" : "去模型库"}
              </Button>
            }
          >
            {en
              ? "Downloads, installs, deployments, glossary curation, and updates appear here."
              : "下载、安装、部署、术语整理、更新等后台任务会出现在这里"}
          </EmptyState>
        ) : undefined
      }
    />
  );
}
