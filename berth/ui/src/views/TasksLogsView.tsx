import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtDataTable,
  ExtEmptyState,
  ExtLogView,
  ExtSearchField,
  ExtSegmented,
  ExtStatusBadge,
  type ExtBannerError,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import {
  copyToClipboard,
  formatBytes,
  formatTimestamp,
  isServiceOfflineError,
  routeTone,
  toBannerError,
  toSuccessBanner,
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

export function TasksLogsView({ api, t, operations, serviceOffline = false, onRefresh }: TasksLogsViewProps): ReactNode {
  const [subTab, setSubTab] = useState<TasksSubTab>("tasks");
  const [logsText, setLogsText] = useState<string>("");
  const [logQuery, setLogQuery] = useState<string>("");
  const [diagJson, setDiagJson] = useState<string>("");
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);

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

  const filteredLines = useMemo(() => {
    const q = logQuery.trim().toLowerCase();
    return logsText
      .split(/\r?\n/)
      .filter(Boolean)
      .filter((line) => !q || line.toLowerCase().includes(q));
  }, [logsText, logQuery]);

  const cancelTask = async (id: string) => {
    setBusy(`cancel:${id}`);
    try {
      await api.cancelTask(id);
      setBanner(toSuccessBanner(t("banner.taskCancelled")));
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
      setBanner(toSuccessBanner(t("tasks.diagLoaded", { bytes: formatBytes(json.length) })));
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const copyDiag = async () => {
    if (!diagJson) return;
    if (await copyToClipboard(diagJson)) {
      setBanner(toSuccessBanner(t("common.copied")));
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
          <ExtButton icon="refresh" variant="secondary" onClick={() => void (subTab === "logs" ? loadLogs() : onRefresh())}>
            {t("common.refresh")}
          </ExtButton>
        </div>
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />

      {subTab === "tasks" ? (
        <div className="ms-card">
          <div className="ms-table-wrap">
            <ExtDataTable
              columns={[
                { key: "kind", header: t("tasks.col.kind"), width: "minmax(0, 22fr)", mono: true, render: (op) => op.kind },
                { key: "state", header: t("tasks.col.state"), width: "minmax(0, 16fr)", render: (op) => <ExtStatusBadge tone={routeTone(op.state)} label={op.state} /> },
                {
                  key: "step",
                  header: t("tasks.col.step"),
                  width: "minmax(0, 36fr)",
                  render: (op) => {
                    const pct = op.total > 0 ? ` (${Math.round((op.progress / op.total) * 100)}%)` : "";
                    return `${op.step || op.error || t("common.none")}${pct}`;
                  },
                },
                { key: "updated", header: t("tasks.col.updated"), width: "minmax(0, 26fr)", render: (op) => formatTimestamp(op.updated_at) },
              ]}
              rows={operations}
              getRowId={(op) => op.id}
              empty={<ExtEmptyState summary={t("common.empty")} />}
              rowActions={(op) =>
                op.state === "running" ? (
                  <ExtButton variant="danger" busy={busy === `cancel:${op.id}`} onClick={() => void cancelTask(op.id)}>
                    {t("banner.cancelTask")}
                  </ExtButton>
                ) : null
              }
            />
          </div>
        </div>
      ) : (
        <div className="ms-stack">
          <div className="ms-row-between">
            <ExtSearchField value={logQuery} onChange={setLogQuery} label={t("tasks.logsFilter")} placeholder={t("tasks.logsFilter")} />
            <div className="ms-row">
              <ExtButton variant="secondary" busy={busy === "diag"} onClick={() => void loadDiagnostics()}>
                {t("tasks.diagLoad")}
              </ExtButton>
              {diagJson ? (
                <ExtButton icon="copy" variant="primary" onClick={() => void copyDiag()}>
                  {t("tasks.diagCopy")}
                </ExtButton>
              ) : null}
            </div>
          </div>

          <div className="ms-card">
            <ExtLogView
              lines={filteredLines}
              mode="compact"
              showToolbar
              defaultFollow
              empty={<ExtEmptyState summary={t("common.empty")} />}
            />
          </div>
        </div>
      )}
    </div>
  );
}
