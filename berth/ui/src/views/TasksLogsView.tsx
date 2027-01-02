import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtDataTable,
  ExtEmptyState,
  ExtLogView,
  ExtRelativeTime,
  ExtSearchField,
  ExtSegmented,
  ExtSkeletonPanel,
  ExtStatusBadge,
  ExtToolbar,
  ExtToolbarSpacer,
  type ExtBannerError,
  type ExtDataTableColumn,
  type ExtDataTableSort,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import {
  copyToClipboard,
  formatBytes,
  isServiceOfflineError,
  parseLogLines,
  routeTone,
  statusLabel,
  toBannerError,
  type NotifyToast,
} from "../helpers";
import type { TranslateFn } from "../i18n";
import type { OperationItem } from "../types";

export interface TasksLogsViewProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly operations: OperationItem[];
  readonly serviceOffline?: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onToast?: NotifyToast;
}

type TasksSubTab = "tasks" | "logs";

export function TasksLogsView({
  api,
  t,
  operations,
  serviceOffline = false,
  onRefresh,
  onToast,
}: TasksLogsViewProps): ReactNode {
  const [subTab, setSubTab] = useState<TasksSubTab>("tasks");
  const [logsText, setLogsText] = useState<string>("");
  const [logQuery, setLogQuery] = useState<string>("");
  const [diagJson, setDiagJson] = useState<string>("");
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);
  const [taskSort, setTaskSort] = useState<ExtDataTableSort | undefined>();

  const loadLogs = useCallback(async () => {
    setBusy("logs");
    try {
      const res = await api.logsGet();
      setLogsText(res.logs ?? "");
    } catch (err) {
      if (!(serviceOffline && isServiceOfflineError(err))) {
        setBanner(toBannerError(err, t));
      }
    } finally {
      setBusy(null);
    }
  }, [api, serviceOffline, t]);

  useEffect(() => {
    if (serviceOffline) return;
    if (subTab === "logs") {
      void loadLogs();
    }
  }, [subTab, loadLogs, serviceOffline]);

  const logEntries = useMemo(() => {
    const q = logQuery.trim().toLowerCase();
    const lines = logsText
      .split(/\r?\n/)
      .filter(Boolean)
      .filter((line) => !q || line.toLowerCase().includes(q));
    return parseLogLines(lines);
  }, [logsText, logQuery]);

  const taskColumns: ExtDataTableColumn<OperationItem>[] = useMemo(() => [
    { key: "kind", header: t("tasks.col.kind"), width: "minmax(0, 22fr)", mono: true, sortValue: (op) => op.kind, render: (op) => op.kind },
    {
      key: "state",
      header: t("tasks.col.state"),
      width: "minmax(0, 16fr)",
      sortValue: (op) => op.state,
      render: (op) => <ExtStatusBadge tone={routeTone(op.state)} label={statusLabel(op.state, t)} />,
    },
    {
      key: "step",
      header: t("tasks.col.step"),
      width: "minmax(0, 36fr)",
      sortValue: (op) => (op.total > 0 ? op.progress / op.total : 0),
      render: (op) => {
        const pct = op.total > 0 ? ` (${Math.round((op.progress / op.total) * 100)}%)` : "";
        return `${op.step || op.error || t("common.none")}${pct}`;
      },
    },
    {
      key: "updated",
      header: t("tasks.col.updated"),
      width: "minmax(0, 26fr)",
      sortValue: (op) => op.updated_at || "",
      render: (op) => <ExtRelativeTime iso={op.updated_at || undefined} />,
    },
  ], [t]);

  const sortedOperations = useMemo(() => {
    if (!taskSort) return operations;
    const col = taskColumns.find((c) => c.key === taskSort.key);
    if (!col?.sortValue) return operations;
    const getValue = col.sortValue;
    const factor = taskSort.dir === "asc" ? 1 : -1;
    return [...operations].sort((a, b) => {
      const va = getValue(a);
      const vb = getValue(b);
      if (typeof va === "number" && typeof vb === "number") {
        return (va - vb) * factor;
      }
      return String(va).localeCompare(String(vb)) * factor;
    });
  }, [operations, taskColumns, taskSort]);

  const cancelTask = async (id: string) => {
    setBusy(`cancel:${id}`);
    setBanner(null);
    try {
      await api.cancelTask(id);
      onToast?.(t("banner.taskCancelled"), "info");
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const loadDiagnostics = async () => {
    setBusy("diag");
    setBanner(null);
    try {
      const res = await api.diagnosticsGet();
      const json = typeof res === "string" ? res : JSON.stringify(res, null, 2);
      setDiagJson(json);
      onToast?.(t("tasks.diagLoaded", { bytes: formatBytes(json.length) }), "ok");
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const copyDiag = async () => {
    if (!diagJson) return;
    if (await copyToClipboard(diagJson)) {
      onToast?.(t("common.copied"), "ok");
    }
  };

  return (
    <div className="ms-stack">
      <div className="ms-header">
        <div>
          <h2 className="ms-title">{t("tasks.title")}</h2>
          <p className="ms-subtitle">{t("tasks.subtitle")}</p>
        </div>
        <div className="ms-row">
          <ExtSegmented<TasksSubTab>
            ariaLabel={t("tasks.title")}
            value={subTab}
            onChange={setSubTab}
            options={[
              { value: "tasks", label: t("tasks.tab.tasks"), count: operations.length },
              { value: "logs", label: t("tasks.tab.logs") },
            ]}
          />
          <ExtButton
            size="sm"
            icon="refresh"
            variant="secondary"
            busy={subTab === "logs" && busy === "logs"}
            onClick={() => void (subTab === "logs" ? loadLogs() : onRefresh())}
          >
            {t("common.refresh")}
          </ExtButton>
        </div>
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />

      {subTab === "tasks" ? (
        <div className="ms-card">
          <div className="ms-table-wrap">
            <ExtDataTable
              columns={taskColumns}
              rows={sortedOperations}
              getRowId={(op) => op.id}
              sort={taskSort}
              onSortChange={setTaskSort}
              hideHeaderWhenEmpty
              empty={<ExtEmptyState summary={t("common.empty")} />}
              rowActions={(op) =>
                op.state === "running" ? (
                  <ExtButton
                    size="sm"
                    icon="stop"
                    variant="danger"
                    busy={busy === `cancel:${op.id}`}
                    onClick={() => void cancelTask(op.id)}
                  >
                    {t("banner.cancelTask")}
                  </ExtButton>
                ) : null
              }
            />
          </div>
        </div>
      ) : (
        <div className="ms-stack">
          <ExtToolbar ariaLabel={t("tasks.tab.logs")}>
            <ExtSearchField value={logQuery} onChange={setLogQuery} label={t("tasks.logsFilter")} placeholder={t("tasks.logsFilter")} />
            <ExtToolbarSpacer />
            <ExtButton
              size="sm"
              variant="secondary"
              busy={busy === "diag"}
              disabled={serviceOffline}
              disabledReason={serviceOffline ? t("err.serviceNotRunning") : undefined}
              onClick={() => void loadDiagnostics()}
            >
              {t("tasks.diagLoad")}
            </ExtButton>
            {diagJson ? (
              <ExtButton size="sm" icon="copy" variant="primary" onClick={() => void copyDiag()}>
                {t("tasks.diagCopy")}
              </ExtButton>
            ) : null}
          </ExtToolbar>

          <div className="ms-card">
            {busy === "logs" && !logsText ? (
              <ExtSkeletonPanel variant="terminal" rows={6} />
            ) : (
              <ExtLogView
                lines={logEntries}
                mode="compact"
                showToolbar
                defaultFollow
                ariaLabel={t("tasks.tab.logs")}
                empty={<ExtEmptyState summary={t("common.empty")} />}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
