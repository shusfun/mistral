import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtDecisionCard,
  type CapabilityClient,
  type ExtBannerError,
  type ExtensionFilesApi,
  type ExtensionServicesApi,
  type WorkspaceViewProps,
  type WorkspaceViewTabSpec,
} from "@berth/ui-sdk";
import { MistralApiClient } from "../api";
import { toBannerError, toSuccessBanner } from "../helpers";
import { createTranslator } from "../i18n";
import type { LiveSnapshot, SidecarStatusResult, StatusResponse, TabId } from "../types";
import { CacheView } from "./CacheView";
import { ChannelsView } from "./ChannelsView";
import { ConnectionView } from "./ConnectionView";
import { GlossaryView } from "./GlossaryView";
import { LocalModelsView } from "./LocalModelsView";
import { OverviewView } from "./OverviewView";
import { SettingsView } from "./SettingsView";
import { TasksLogsView } from "./TasksLogsView";
import { TranslateView } from "./TranslateView";

export interface MistralWorkbenchProps {
  readonly viewProps: WorkspaceViewProps;
  readonly client: CapabilityClient;
  readonly files?: ExtensionFilesApi;
  readonly services?: ExtensionServicesApi;
}

function isStatusResponsePayload(value: unknown): value is StatusResponse {
  if (!value || typeof value !== "object") return false;
  return "status" in value && "settings" in value && "operations" in value;
}

function isLiveSnapshotPayload(value: unknown): value is LiveSnapshot {
  if (!value || typeof value !== "object") return false;
  return "primary_route" in value && "window_1m" in value;
}

export function buildSubTabs(
  locale: string | undefined,
  counts?: { pendingPairings: number; pendingGlossary: number; runningTasks: number },
): WorkspaceViewTabSpec[] {
  const t = createTranslator(locale);
  return [
    { id: "overview", label: t("tab.overview"), icon: "activity", group: t("group.workspace") },
    { id: "translate", label: t("tab.translate"), icon: "terminal", group: t("group.workspace") },
    { id: "channels", label: t("tab.channels"), icon: "layers", group: t("group.manage") },
    { id: "local-models", label: t("tab.localModels"), icon: "server", group: t("group.manage") },
    {
      id: "glossary",
      label: t("tab.glossary"),
      icon: "code",
      group: t("group.manage"),
      badge: counts && counts.pendingGlossary > 0 ? counts.pendingGlossary : undefined,
      tone: counts && counts.pendingGlossary > 0 ? "warn" : undefined,
    },
    {
      id: "connection",
      label: t("tab.connection"),
      icon: "key",
      group: t("group.manage"),
      badge: counts && counts.pendingPairings > 0 ? counts.pendingPairings : undefined,
      tone: counts && counts.pendingPairings > 0 ? "warn" : undefined,
    },
    { id: "cache", label: t("tab.cache"), icon: "database", group: t("group.system") },
    {
      id: "tasks",
      label: t("tab.tasks"),
      icon: "logs",
      group: t("group.system"),
      badge: counts && counts.runningTasks > 0 ? counts.runningTasks : undefined,
      tone: counts && counts.runningTasks > 0 ? "info" : undefined,
    },
    { id: "settings", label: t("tab.settings"), icon: "storage", group: t("group.system") },
  ];
}

function isTabId(val: string | undefined): val is TabId {
  return (
    val === "overview" ||
    val === "translate" ||
    val === "channels" ||
    val === "local-models" ||
    val === "glossary" ||
    val === "connection" ||
    val === "cache" ||
    val === "tasks" ||
    val === "settings"
  );
}

export function MistralWorkbench({ viewProps, client, files, services }: MistralWorkbenchProps): ReactNode {
  const api = useMemo(() => new MistralApiClient(client), [client]);
  const t = useMemo(() => createTranslator(viewProps.locale), [viewProps.locale]);
  const activeTab: TabId = isTabId(viewProps.activeSubTab) ? viewProps.activeSubTab : "overview";

  const [sidecarStatus, setSidecarStatus] = useState<SidecarStatusResult | null>(null);
  const [live, setLive] = useState<LiveSnapshot | null>(null);
  const [globalBanner, setGlobalBanner] = useState<ExtBannerError | null>(null);
  const [pairBusy, setPairBusy] = useState<string | null>(null);
  const lastSyncSigRef = useRef<string>("");
  const lastEventAtRef = useRef<number>(0);
  const prevRunningOpsRef = useRef<Map<string, string>>(new Map());

  const applyStatusUpdate = useCallback((nextStatus: StatusResponse) => {
    const prevRunning = prevRunningOpsRef.current;
    const nextRunning = new Map<string, string>();
    for (const op of nextStatus.operations ?? []) {
      if (op.state === "running") {
        nextRunning.set(op.id, op.kind);
      } else if (prevRunning.has(op.id)) {
        if (op.state === "success") {
          setGlobalBanner(toSuccessBanner(t("banner.taskCompleted", { kind: op.kind })));
        } else if (op.state === "failed") {
          setGlobalBanner({
            kind: "business",
            message: t("banner.taskFailed", { kind: op.kind, error: op.error || "failed" }),
          });
        }
      }
    }
    prevRunningOpsRef.current = nextRunning;
    setSidecarStatus((prev) => ({
      ...(prev ?? { running: true }),
      running: true,
      url: prev?.url || nextStatus.endpoint,
      extension_dir: prev?.extension_dir || nextStatus.extension?.directory,
      status: nextStatus,
    }));
  }, [t]);

  const refresh = useCallback(async () => {
    try {
      const st = await api.status();
      if (st.running && st.status) {
        const nextRunning = new Map<string, string>();
        for (const op of st.status.operations ?? []) {
          if (op.state === "running") nextRunning.set(op.id, op.kind);
        }
        prevRunningOpsRef.current = nextRunning;
      }
      setSidecarStatus(st);
      if (st.running && st.status) {
        try {
          const lv = await api.live();
          setLive(lv);
        } catch {
          // live snapshot is best-effort
        }
      }
    } catch (err) {
      setGlobalBanner(toBannerError(err, t));
    }
  }, [api, t]);

  useEffect(() => {
    void refresh();
  }, [refresh, viewProps.generation]);

  useEffect(() => {
    if (!client.onEvent) return;
    const unsubscribe = client.onEvent(
      (ev) => {
        if (ev.topic === "service.status" && isStatusResponsePayload(ev.data)) {
          lastEventAtRef.current = Date.now();
          applyStatusUpdate(ev.data);
        } else if (ev.topic === "service.live" && isLiveSnapshotPayload(ev.data)) {
          lastEventAtRef.current = Date.now();
          setLive(ev.data);
        }
      },
      { topic: ["service.status", "service.live"] },
    );
    return unsubscribe;
  }, [client, applyStatusUpdate]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (Date.now() - lastEventAtRef.current < 20000) return;
      void refresh();
    }, 15000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const status = sidecarStatus?.status ?? null;
  const serviceOffline = !sidecarStatus?.running;
  const pendingPairings = status?.extension?.pending_pairings ?? [];
  const pendingGlossary = status?.glossary?.pending ?? 0;
  const runningTasks = (status?.operations ?? []).filter((op) => op.state === "running");

  useEffect(() => {
    if (!viewProps.onSyncSubTabs) return;
    const sig = `${viewProps.locale}|${activeTab}|${pendingPairings.length}|${pendingGlossary}|${runningTasks.length}`;
    if (lastSyncSigRef.current === sig) return;
    lastSyncSigRef.current = sig;
    viewProps.onSyncSubTabs(
      buildSubTabs(viewProps.locale, {
        pendingPairings: pendingPairings.length,
        pendingGlossary,
        runningTasks: runningTasks.length,
      }),
      activeTab,
    );
  }, [viewProps, activeTab, pendingPairings.length, pendingGlossary, runningTasks.length]);

  const handlePair = async (requestId: string, approve: boolean) => {
    setPairBusy(requestId);
    setGlobalBanner(null);
    try {
      if (approve) {
        await api.pairApprove(requestId);
        setGlobalBanner(toSuccessBanner(t("banner.pairingApproved")));
      } else {
        await api.pairReject(requestId);
        setGlobalBanner(toSuccessBanner(t("banner.pairingRejected")));
      }
      await refresh();
    } catch (err) {
      setGlobalBanner(toBannerError(err, t));
    } finally {
      setPairBusy(null);
    }
  };

  const handleCancelRunning = async (id: string) => {
    setGlobalBanner(null);
    try {
      await api.cancelTask(id);
      setGlobalBanner(toSuccessBanner(t("banner.taskCancelled")));
      await refresh();
    } catch (err) {
      setGlobalBanner(toBannerError(err, t));
    }
  };

  return (
    <div data-ext="mistral" className="ms-stack">
      <ExtBanner error={globalBanner} onDismiss={() => setGlobalBanner(null)} dismissLabel={t("common.dismiss")} />

      {sidecarStatus && !sidecarStatus.running ? (
        <div className="ms-notice-warn" role="alert">
          <span>{t("banner.serviceDown")}</span>
        </div>
      ) : null}

      {sidecarStatus?.reauth_required ? (
        <div className="ms-notice-warn" role="alert">
          <span>{t("banner.reauthRequired", { reason: sidecarStatus.reauth_reason || "reauth_required" })}</span>
        </div>
      ) : null}

      {pendingPairings.length > 0 ? (
        <div className="ms-notice-warn" role="alert">
          <strong>{t("banner.pendingPairingTitle", { count: pendingPairings.length })}</strong>
          <span className="ms-muted">{t("banner.pendingPairingHint")}</span>
          <div className="ms-stack-sm">
            {pendingPairings.map((ticket) => (
              <ExtDecisionCard
                key={ticket.request_id}
                density="row"
                title={ticket.client_label || ticket.client_type || ticket.request_id}
                summary={<span className="ms-pairing-code">{ticket.code}</span>}
                actions={
                  <div className="ms-row">
                    <ExtButton
                      icon="check"
                      variant="primary"
                      busy={pairBusy === ticket.request_id}
                      onClick={() => void handlePair(ticket.request_id, true)}
                    >
                      {t("banner.pairingApprove")}
                    </ExtButton>
                    <ExtButton
                      icon="close"
                      variant="danger"
                      busy={pairBusy === ticket.request_id}
                      onClick={() => void handlePair(ticket.request_id, false)}
                    >
                      {t("banner.pairingReject")}
                    </ExtButton>
                  </div>
                }
              />
            ))}
          </div>
        </div>
      ) : null}

      {runningTasks[0] ? (() => {
        const firstTask = runningTasks[0];
        return (
          <div className="ms-card">
            <div className="ms-row-between">
              <span className="ms-mono">
                {t("banner.activeTask", {
                  kind: firstTask.kind,
                  step: firstTask.step || t("status.running"),
                })}
              </span>
              <ExtButton variant="danger" onClick={() => void handleCancelRunning(firstTask.id)}>
                {t("banner.cancelTask")}
              </ExtButton>
            </div>
          </div>
        );
      })() : null}

      {activeTab === "overview" ? (
        <OverviewView api={api} t={t} sidecarStatus={sidecarStatus} live={live} serviceOffline={serviceOffline} onRefresh={refresh} />
      ) : null}
      {activeTab === "translate" ? (
        <TranslateView api={api} t={t} status={status} locale={viewProps.locale} files={files} serviceOffline={serviceOffline} onRefresh={refresh} />
      ) : null}
      {activeTab === "channels" ? (
        <ChannelsView api={api} t={t} serviceOffline={serviceOffline} onRefresh={refresh} />
      ) : null}
      {activeTab === "local-models" ? (
        <LocalModelsView api={api} t={t} status={status} files={files} services={services} serviceOffline={serviceOffline} onRefresh={refresh} />
      ) : null}
      {activeTab === "glossary" ? (
        <GlossaryView
          api={api}
          t={t}
          files={files}
          defaultTargetLang={status?.settings?.default_target_lang || "zh-CN"}
          serviceOffline={serviceOffline}
          onRefresh={refresh}
        />
      ) : null}
      {activeTab === "connection" ? (
        <ConnectionView api={api} t={t} sidecarStatus={sidecarStatus} serviceOffline={serviceOffline} onRefresh={refresh} />
      ) : null}
      {activeTab === "cache" ? (
        <CacheView api={api} t={t} status={status} serviceOffline={serviceOffline} onRefresh={refresh} />
      ) : null}
      {activeTab === "tasks" ? (
        <TasksLogsView api={api} t={t} operations={status?.operations ?? []} serviceOffline={serviceOffline} onRefresh={refresh} />
      ) : null}
      {activeTab === "settings" ? (
        <SettingsView api={api} t={t} status={status} onRefresh={refresh} />
      ) : null}
    </div>
  );
}
