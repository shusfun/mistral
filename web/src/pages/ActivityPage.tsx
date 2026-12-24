import {
  Badge,
  Button,
  DataList,
  FeedbackBanner,
  IconListChecks,
  IconRefresh,
  IconSquare,
  SettingGroup,
  runTracked,
  toast,
  useFeedbackStore,
} from "@shared/design-system";
import { api, isDesktopMode, nativeCommand } from "../api";
import { OperationProgress } from "../components/OperationProgress";
import {
  formatOpKind,
  formatRuntimeState,
  t,
  toUiLang,
  type ManagerLocale,
} from "../i18n";
import { formatOperationKind, formatOperationState } from "../operation-labels";
import type { OperationItem, RouteId } from "../types";
import { PageHeader } from "../ui/primitives";
import { EmptyState } from "../ui/primitives";

export function ActivityPage({
  operations,
  locale,
  active = true,
  onRefresh,
  onNavigate,
}: {
  operations: OperationItem[];
  locale: ManagerLocale;
  active?: boolean;
  onRefresh: () => Promise<void>;
  onNavigate?: (route: RouteId) => void;
}) {
  void active;
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";

  const sorted = [...operations].sort(
    (a, b) =>
      new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime(),
  );
  const runningCount = sorted.filter((o) => o.state === "running").length;

  const handleCancelOp = (op: OperationItem) =>
    runTracked(
      { key: `op:cancel:${op.id}`, scope: "activity", lang: uiLang },
      async () => {
        await api("/api/v1/tasks/cancel", { id: op.id });
        await onRefresh();
        toast(en ? "Task cancelled." : "已取消后台任务。", "info");
      },
    );

  // M-29 & M-30: Per-task busy guard + full repository & prepare parameters on Retry
  const handleRetryOp = (op: OperationItem) =>
    runTracked(
      { key: `op:retry:${op.id}`, scope: "activity", lang: uiLang },
      async () => {
        if (op.kind === "prepare" && op.prepare) {
          await api("/api/v1/deployments/prepare", op.prepare);
        } else if (op.kind === "fallback_cpu") {
          const q = op.deployment_id
            ? `?model=${encodeURIComponent(op.deployment_id)}`
            : "";
          await api(`/api/v1/runtime/fallback-cpu${q}`, {});
        } else if (op.kind === "ocr_install") {
          await api("/api/v1/ocr/install", {});
        } else if (op.kind === "install" && op.asset_kind) {
          await api("/api/v1/assets/install", {
            kind: op.asset_kind,
            id: op.asset_id || "",
            repository: op.repository || "",
          });
        } else if (op.kind === "update") {
          if (isDesktopMode) await nativeCommand("update");
          else await api("/api/v1/update/install", {});
        }
        await onRefresh();
        toast(en ? "Retrying task…" : "已重新发起任务…", "info");
      },
    );

  const canRetry = (op: OperationItem) =>
    (op.state === "failed" ||
      op.state === "cancelled" ||
      op.state === "interrupted") &&
    (op.kind === "prepare" ||
      op.kind === "install" ||
      op.kind === "fallback_cpu" ||
      op.kind === "ocr_install");

  return (
    <section class="panel mg-section">
      <PageHeader
        title={t(locale, "navActivity")}
        meta={<><Badge tone={runningCount > 0 ? "info" : "neutral"}>
            {runningCount > 0
              ? en
                ? `${runningCount} Running`
                : `${runningCount} 项运行中`
              : en
                ? `${sorted.length} Total`
                : `共 ${sorted.length} 条`}
          </Badge></>}
        actions={<><Button
          size="sm"
          icon={<IconRefresh size={13} />}
          onClick={() => void onRefresh()}
        >
          {en ? "Refresh" : "刷新"}
        </Button></>}
      />

      <FeedbackBanner scope="activity" lang={uiLang} />

      <SettingGroup
        description={
          en
            ? "Interrupted downloads keep verified .part chunks and resume automatically on retry."
            : "中断或取消的下载会保留已完成分片（.part），点击重试即可断点续传。"
        }
        padded
      >
        {!sorted.length ? (
          <EmptyState
            compact
            icon={<IconListChecks size={20} />}
            title={en ? "No tasks yet" : "还没有任务"}
            action={
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  if (onNavigate) onNavigate("models");
                  else window.location.hash = "#models";
                }}
              >
                {en ? "Browse models" : "去下载模型"}
              </Button>
            }
          >
            {en
              ? "Downloads, imports and updates show up here with their progress."
              : "下载、导入和更新会显示在这里，并带进度。"}
          </EmptyState>
        ) : null}
        {sorted.length ? <DataList
          items={sorted}
          getKey={(op) => op.id}
          emptyMessage={
            en ? "No background tasks yet." : "暂无后台下载、导入或更新记录。"
          }
          lang={uiLang}
          renderItem={(op) => {
            const badgeTone =
              op.state === "running"
                ? "info"
                : op.state === "pending_restart"
                  ? "warning"
                  : op.state === "success"
                    ? "success"
                    : op.state === "failed"
                      ? "error"
                      : "neutral";
            const badgeText =
              op.state === "pending_restart"
                ? formatOperationState(op.state, uiLang)
                : formatRuntimeState(locale, op.state);
            const opKindLabel = formatOperationKind(op.kind, uiLang) || formatOpKind(locale, op.kind);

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
                      <strong>
                        {opKindLabel}
                        {op.asset_id
                          ? ` · ${op.asset_id}`
                          : op.deployment_id
                            ? ` · ${op.deployment_id}`
                            : ""}
                      </strong>
                      <Badge tone={badgeTone}>{badgeText}</Badge>
                    </div>
                    <p class="hint" style={{ margin: "4px 0 0" }}>
                      {[
                        op.repository
                          ? `${en ? "Repo" : "仓库"}: ${op.repository}`
                          : "",
                        new Date(op.updated_at).toLocaleString(),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>

                  <div class="actions" style={{ margin: 0 }}>
                    {op.state === "running" ? (
                      <Button
                        size="sm"
                        variant="danger"
                        icon={<IconSquare size={12} />}
                        busy={store.isBusy(`op:cancel:${op.id}`)}
                        onClick={() => void handleCancelOp(op)}
                      >
                        {en ? "Cancel" : "取消"}
                      </Button>
                    ) : null}
                    {canRetry(op) ? (
                      <Button
                        size="sm"
                        variant="primary"
                        icon={<IconRefresh size={13} />}
                        busy={store.isBusy(`op:retry:${op.id}`)}
                        disabled={runningCount > 0}
                        title={
                          runningCount > 0
                            ? en
                              ? "Wait for running tasks to finish before retrying"
                              : "有其他任务正在运行，请等待完成后重试"
                            : undefined
                        }
                        onClick={() => void handleRetryOp(op)}
                      >
                        {en ? "Retry" : "重试"}
                      </Button>
                    ) : null}
                  </div>
                </div>

                <OperationProgress
                  op={op}
                  kindLabel={opKindLabel}
                  compact
                  hideHeader
                  lang={uiLang}
                />
              </div>
            );
          }}
        /> : null}
      </SettingGroup>
    </section>
  );
}
