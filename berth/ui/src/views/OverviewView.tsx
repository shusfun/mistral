import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtDataTable,
  ExtDisclosure,
  ExtInspectorSection,
  ExtKeyValueRow,
  ExtMetricStrip,
  ExtSegmented,
  ExtStatusBadge,
  type ExtBannerError,
  type ExtDataTableColumn,
  type ExtMetricStripItem,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import { formatPercent, isServiceOfflineError, routeTone, toBannerError, toSuccessBanner, type NotifyToast } from "../helpers";
import type { TranslateFn } from "../i18n";
import type { LiveRecentSegment, LiveSnapshot, SidecarStatusResult, StatsResponse, StatsWindow } from "../types";

export interface OverviewViewProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly sidecarStatus: SidecarStatusResult | null;
  readonly live: LiveSnapshot | null;
  readonly serviceOffline?: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onToast?: NotifyToast;
}

interface ChannelHealthRow {
  readonly id: string;
  readonly label: string;
  readonly model: string;
  readonly state: string;
  readonly latency: string;
  readonly error: string;
}

export function OverviewView({ api, t, sidecarStatus, live, serviceOffline = false, onRefresh }: OverviewViewProps): ReactNode {
  const [windowKey, setWindowKey] = useState<StatsWindow>("today");
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);

  const loadStats = useCallback(async (win: StatsWindow) => {
    try {
      const res = await api.stats(win);
      setStats(res);
    } catch (err) {
      if (!(serviceOffline && isServiceOfflineError(err))) {
        setBanner(toBannerError(err, t));
      }
    }
  }, [api, serviceOffline, t]);

  useEffect(() => {
    if (sidecarStatus?.running) {
      void loadStats(windowKey);
    }
  }, [sidecarStatus?.running, windowKey, loadStats]);

  const status = sidecarStatus?.status;
  const engineState = status?.status?.state;
  const engineRunning = engineState === "running" || engineState === "ready";
  const cacheLookups = live?.store_cache?.lookups ?? status?.translation_store?.lookups ?? 0;
  const cacheHits = live?.store_cache?.hits ?? status?.translation_store?.hits ?? 0;
  const hitRatio = cacheLookups > 0 ? cacheHits / cacheLookups : null;
  const onlineClients = (status?.extension?.grants ?? []).filter((g) => g.online).length;

  const metrics: ExtMetricStripItem[] = useMemo(() => [
    {
      metricKey: "service",
      label: t("overview.metric.service"),
      value: sidecarStatus?.running ? t("status.running") : t("status.stopped"),
      tone: sidecarStatus?.running ? "ok" : "neutral",
    },
    {
      metricKey: "route",
      label: t("overview.metric.route"),
      value: live?.primary_route?.label || status?.primary_route?.label || t("common.none"),
      sub: live?.primary_route?.model || status?.primary_route?.model || "",
      tone: "neutral",
    },
    {
      metricKey: "cache",
      label: t("overview.metric.cacheHit"),
      value: formatPercent(hitRatio),
      tone: hitRatio !== null && hitRatio >= 0.4 ? "ok" : "neutral",
    },
    {
      metricKey: "clients",
      label: t("overview.metric.clients"),
      value: String(onlineClients),
      tone: onlineClients > 0 ? "ok" : "neutral",
    },
    {
      metricKey: "segments",
      label: t("overview.metric.segments"),
      value: String(stats?.total_segments ?? live?.window_1m?.segments ?? 0),
      tone: "neutral",
    },
    {
      metricKey: "pending",
      label: t("overview.metric.pendingTerms"),
      value: String(status?.glossary?.pending ?? 0),
      tone: (status?.glossary?.pending ?? 0) > 0 ? "warn" : "neutral",
    },
  ], [sidecarStatus?.running, live, status, hitRatio, onlineClients, stats, t]);

  const channelRows: ChannelHealthRow[] = useMemo(() => {
    const healthMap = live?.route_health ?? status?.route_health ?? {};
    return (status?.channels ?? []).map((ch) => {
      const h = healthMap[ch.id];
      return {
        id: ch.id,
        label: ch.label || ch.id,
        model: ch.model || t("common.none"),
        state: ch.enabled ? (h?.state ?? "ok") : "disabled",
        latency: typeof h?.last_latency_ms === "number" ? `${h.last_latency_ms} ms` : t("common.none"),
        error: h?.last_error ?? "",
      };
    });
  }, [live, status, t]);

  const channelColumns: ExtDataTableColumn<ChannelHealthRow>[] = useMemo(() => [
    { key: "label", header: t("channels.col.label"), width: "minmax(0, 24fr)", render: (r) => r.label },
    { key: "model", header: t("channels.col.model"), width: "minmax(0, 26fr)", mono: true, render: (r) => r.model },
    {
      key: "state",
      header: t("channels.col.health"),
      width: "minmax(0, 16fr)",
      render: (r) => <ExtStatusBadge tone={routeTone(r.state)} label={r.state} />,
    },
    { key: "latency", header: t("overview.col.latency"), width: "minmax(0, 14fr)", mono: true, render: (r) => r.latency },
    { key: "error", header: t("overview.col.detail"), width: "minmax(0, 20fr)", render: (r) => r.error || t("common.none") },
  ], [t]);

  const recentColumns: ExtDataTableColumn<LiveRecentSegment>[] = useMemo(() => [
    { key: "client", header: t("overview.col.client"), width: "minmax(0, 20fr)", render: (r) => r.client_label || r.client_type },
    { key: "route", header: t("overview.col.route"), width: "minmax(0, 18fr)", render: (r) => r.route_id },
    { key: "model", header: t("overview.col.model"), width: "minmax(0, 24fr)", mono: true, render: (r) => r.model || t("common.none") },
    { key: "kind", header: t("overview.col.sourceKind"), width: "minmax(0, 14fr)", render: (r) => r.source_kind },
    { key: "ms", header: t("overview.col.latency"), width: "minmax(0, 12fr)", mono: true, render: (r) => `${r.duration_ms} ms` },
    {
      key: "err",
      header: t("common.status"),
      width: "minmax(0, 12fr)",
      render: (r) => <ExtStatusBadge tone={r.error ? "danger" : "ok"} label={r.error ? t("status.error") : t("status.healthy")} />,
    },
  ], [t]);

  const runRuntime = async (action: "start" | "stop" | "restart" | "fallback-cpu") => {
    setBusyAction(action);
    setBanner(null);
    try {
      await api.runtimeControl(action);
      setBanner(toSuccessBanner(t("overview.runtimeActionDone")));
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const extDir = sidecarStatus?.extension_dir || status?.extension?.directory || "";
  const inferUrl = sidecarStatus?.url || status?.endpoint || "";
  const recentRows = (live?.recent_segments ?? []).slice(0, 20);

  return (
    <div className="ms-stack-sm">
      <div className="ms-header">
        <div>
          <h2 className="ms-title">{t("overview.title")}</h2>
          <p className="ms-subtitle">{t("overview.subtitle")}</p>
        </div>
        <ExtButton icon="refresh" variant="secondary" onClick={() => void onRefresh()}>
          {t("common.refresh")}
        </ExtButton>
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />
      <ExtMetricStrip items={metrics} ariaLabel={t("overview.title")} />

      <div className="ms-card ms-card-compact">
        <div className="ms-row-between">
          <div className="ms-row">
            <h3 className="ms-section-title">{t("overview.runtimeSection")}</h3>
            <ExtStatusBadge
              tone={routeTone(status?.status?.state)}
              label={status?.status?.state || t("status.stopped")}
            />
          </div>
          <div className="ms-row">
            <ExtButton icon="play" variant="secondary" disabled={serviceOffline || engineRunning} busy={busyAction === "start"} onClick={() => void runRuntime("start")}>
              {t("overview.runtimeStart")}
            </ExtButton>
            <ExtButton icon="stop" variant="secondary" disabled={serviceOffline || !engineRunning} busy={busyAction === "stop"} onClick={() => void runRuntime("stop")}>
              {t("overview.runtimeStop")}
            </ExtButton>
            <ExtButton icon="refresh" variant="secondary" disabled={serviceOffline} busy={busyAction === "restart"} onClick={() => void runRuntime("restart")}>
              {t("overview.runtimeRestart")}
            </ExtButton>
            <ExtButton variant="secondary" disabled={serviceOffline} busy={busyAction === "fallback-cpu"} onClick={() => void runRuntime("fallback-cpu")}>
              {t("overview.runtimeFallbackCpu")}
            </ExtButton>
          </div>
        </div>
        {status?.status?.model ? (
          <ExtKeyValueRow label={t("overview.col.model")} value={status.status.model} mono />
        ) : null}
      </div>

      <div className="ms-card ms-card-compact">
        <h3 className="ms-section-title">{t("overview.channelsSection")}</h3>
        <div className="ms-table-wrap">
          <ExtDataTable
            columns={channelColumns}
            rows={channelRows}
            getRowId={(r) => r.id}
            compact
            empty={<div className="ms-table-empty">{t("common.empty")}</div>}
          />
        </div>
      </div>

      <div className="ms-card ms-card-compact">
        <div className="ms-row-between">
          <h3 className="ms-section-title">{t("overview.statsSection")}</h3>
          <ExtSegmented<StatsWindow>
            ariaLabel={t("overview.statsSection")}
            value={windowKey}
            onChange={(next) => setWindowKey(next)}
            options={[
              { value: "1h", label: t("overview.window.1h") },
              { value: "today", label: t("overview.window.today") },
              { value: "24h", label: t("overview.window.24h") },
              { value: "48h", label: t("overview.window.48h") },
            ]}
          />
        </div>
        <div className="ms-table-wrap">
          <ExtDataTable
            columns={[
              { key: "client", header: t("overview.col.client"), width: "minmax(0, 26fr)", render: (c) => c.display_name || c.client_key },
              { key: "seg", header: t("overview.col.segments"), width: "minmax(0, 16fr)", mono: true, render: (c) => String(c.total_segments) },
              { key: "ok", header: t("overview.col.successRate"), width: "minmax(0, 18fr)", mono: true, render: (c) => formatPercent(c.success_rate) },
              { key: "hit", header: t("overview.metric.cacheHit"), width: "minmax(0, 18fr)", mono: true, render: (c) => formatPercent(c.cache_hit_rate) },
              { key: "p50", header: t("overview.col.latency"), width: "minmax(0, 22fr)", mono: true, render: (c) => `${c.p50_ms} ms` },
            ]}
            rows={stats?.clients ?? []}
            getRowId={(c) => c.client_key}
            compact
            empty={<div className="ms-table-empty">{t("common.empty")}</div>}
          />
        </div>
      </div>

      <div className="ms-card ms-card-compact">
        <h3 className="ms-section-title">{t("overview.recentSection")}</h3>
        <div className="ms-table-wrap">
          <ExtDataTable
            columns={recentColumns}
            rows={recentRows}
            getRowId={(r, ) => `${r.ts}-${r.route_id}-${r.duration_ms}-${r.client_type}`}
            compact
            empty={<div className="ms-table-empty">{t("common.empty")}</div>}
          />
        </div>
      </div>

      <ExtDisclosure title={t("overview.devDetails")} defaultOpen={false}>
        <ExtInspectorSection title={t("overview.devDetails")}>
          <ExtKeyValueRow label={t("overview.inferUrl")} value={inferUrl || t("common.none")} mono copyValue={inferUrl || undefined} />
          <ExtKeyValueRow label={t("overview.extensionDir")} value={extDir || t("common.none")} mono copyValue={extDir || undefined} />
          <ExtKeyValueRow label={t("overview.version")} value={status?.version || t("common.none")} mono />
          <ExtKeyValueRow
            label={t("overview.platform")}
            value={`${status?.platform || t("common.none")} / ${status?.selected_backend || t("common.none")}`}
            mono
          />
          <ExtKeyValueRow
            label={t("overview.backendReason")}
            value={status?.backend_decision?.reason || t("common.none")}
          />
        </ExtInspectorSection>
      </ExtDisclosure>
    </div>
  );
}
