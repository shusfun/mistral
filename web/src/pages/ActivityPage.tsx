import {
  Badge,
  Button,
  DataList,
  FeedbackBanner,
  IconListChecks,
  IconRefresh,
  IconSquare,
  SettingGroup,
  feedbackStore,
  runTracked,
  useFeedbackStore,
} from "@shared/design-system";
import { api, isDesktopMode, nativeCommand } from "../api";
import { OperationProgress } from "../components/OperationProgress";
import { t, toUiLang, type ManagerLocale } from "../i18n";
import {
  canRetryOperation,
  findConflictingRunningOp,
  formatConflictMessage,
  normalizeOperationForDisplay,
  resolveTaskTriggerError,
  routeForOperation,
} from "../long-task";
import { formatOperationKind, formatOperationState } from "../operation-labels";
import type { OperationItem, RouteId } from "../types";
import { EmptyState, PageHeader } from "../ui/primitives";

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

  const goToSourcePage = (op: OperationItem) => {
    const target = routeForOperation(op);
    if (onNavigate) onNavigate(target);
    else window.location.hash = `#${target}`;
  };

  const handleCancelOp = (op: OperationItem) =>
    runTracked(
      { key: `op:cancel:${op.id}`, scope: "activity", lang: uiLang },
      async () => {
        feedbackStore.clearBanner("activity");
        await api("/api/v1/tasks/cancel", { id: op.id });
        await onRefresh();
      },
    );

  // M-29 & M-30: Per-task busy guard + full repository & prepare parameters on Retry
  const handleRetryOp = (op: OperationItem) =>
    runTracked(
      { key: `op:retry:${op.id}`, scope: "activity", lang: uiLang },
      async () => {
        try {
          feedbackStore.clearBanner("activity");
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
            feedbackStore.setBanner("activity", {
              tone: "error",
              message: resolved.message,
              detail: resolved.detail,
            });
          }
        }
      },
    );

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
            ? "Audit history of downloads, installs, imports, updates and deployments. Live progress is shown on each originating page."
            : "记录下载、安装、导入、更新与部署的历史记录。进行中的任务可在对应发起页就地查看进度与取消。"
        }
        padded
      >
        {!sorted.length ? (
          <EmptyState
            compact
            icon={<IconListChecks size={20} />}
            title={en ? "No records yet" : "还没有任务记录"}
            action={
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  if (onNavigate) onNavigate("models");
                  else window.location.hash = "#models";
                }}
              >
                {en ? "Browse models" : "去模型与运行时"}
              </Button>
            }
          >
            {en
              ? "Downloads, installs and deployments are recorded here as history."
              : "下载、安装和部署等历史操作会记录在这里。"}
          </EmptyState>
        ) : null}
        {sorted.length ? <DataList
          items={sorted}
          getKey={(op) => op.id}
          emptyMessage={
            en ? "No history records yet." : "暂无历史操作记录。"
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
            const badgeText = formatOperationState(op.state, uiLang);
            const opKindLabel = formatOperationKind(op.kind, uiLang);
            const conflict = canRetryOperation(op)
              ? findConflictingRunningOp(op, sorted)
              : undefined;
            const displayOp = normalizeOperationForDisplay(op);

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
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => goToSourcePage(op)}
                    >
                      {en ? "Open" : "前往"}
                    </Button>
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
                    {canRetryOperation(op) ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<IconRefresh size={13} />}
                        busy={store.isBusy(`op:retry:${op.id}`)}
                        disabled={Boolean(conflict)}
                        title={
                          conflict
                            ? formatConflictMessage(conflict.kind, uiLang)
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
                  op={
                    op.state === "running" || op.state === "pending_restart"
                      ? { ...displayOp, detail: undefined }
                      : displayOp
                  }
                  kindLabel={opKindLabel}
                  compact
                  hideHeader
                  lang={uiLang}
                  successDetail={
                    op.state === "success"
                      ? en
                        ? `${opKindLabel} completed.`
                        : `${opKindLabel}已完成。`
                      : undefined
                  }
                />
              </div>
            );
          }}
        /> : null}
      </SettingGroup>
    </section>
  );
}
