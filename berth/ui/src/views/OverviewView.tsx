import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtCopyPill,
  ExtDataTable,
  ExtDisclosure,
  ExtInspectorSection,
  ExtKeyValueRow,
  ExtMetricStrip,
  ExtPathChip,
  ExtRelativeTime,
  ExtSegmented,
  ExtSkeletonPanel,
  ExtStatusBadge,
  type ExtBannerError,
  type ExtDataTableColumn,
  type ExtDataTableSort,
  type ExtMetricStripItem,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import {
  copyToClipboard,
  formatPercent,
  isServiceOfflineError,
  routeTone,
  statusLabel,
  toBannerError,
  type NotifyToast,
} from "../helpers";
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
  readonly latencyMs: number | null;
  readonly error: string;
}

type StatsClientRow = StatsResponse["clients"][number];

function sortRows<T>(
  rows: readonly T[],
  columns: readonly ExtDataTableColumn<T>[],
  sort: ExtDataTableSort | undefined,
): T[] {
  if (!sort) return [...rows];
  const col = columns.find((c) => c.key === sort.key);
  if (!col?.sortValue) return [...rows];
  const getValue = col.sortValue;
  const factor = sort.dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = getValue(a);
    const vb = getValue(b);
    if (typeof va === "number" && typeof vb === "number") {
      return (va - vb) * factor;
    }
    return String(va).localeCompare(String(vb)) * factor;
  });
}

export function OverviewView({
  api,
  t,
  sidecarStatus,
  live,
  serviceOffline = false,
  onRefresh,
  onToast,
}: OverviewViewProps): ReactNode {
  const [windowKey, setWindowKey] = useState<StatsWindow>("today");
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [statsLoading, setStatsLoading] = useState<boolean>(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);
  const [channelSort, setChannelSort] = useState<ExtDataTableSort | undefined>();
  const [statsSort, setStatsSort] = useState<ExtDataTableSort | undefined>();
  const [recentSort, setRecentSort] = useState<ExtDataTableSort | undefined>();

  const loadStats = useCallback(async (win: StatsWindow) => {
    setStatsLoading(true);
    try {
      const res = await api.stats(win);
      setStats(res);
    } catch (err) {
      if (!(serviceOffline && isServiceOfflineError(err))) {
        setBanner(toBannerError(err, t));
      }
    } finally {
      setStatsLoading(false);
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
  const hitPct = hitRatio !== null ? Math.round(hitRatio * 100) : null;
  const onlineClients = (status?.extension?.grants ?? []).filter((g) => g.online).length;

  const primaryMetrics: ExtMetricStripItem[] = useMemo(() => [
    {
      metricKey: "service",
      label: t("overview.metric.service"),
      value: sidecarStatus?.running ? t("status.running") : t("status.stopped"),
      tone: sidecarStatus?.running ? "ok" : "neutral",
      state: sidecarStatus?.running ? "ready" : "pending",
    },
    {
      metricKey: "route",
      label: t("overview.metric.route"),
      value: live?.primary_route?.label || status?.primary_route?.label || t("common.none"),
      sub: live?.primary_route?.model || status?.primary_route?.model || "",
      tone: "neutral",
      state: live?.primary_route?.label || status?.primary_route?.label ? "ready" : "pending",
    },
    {
      metricKey: "cache",
      label: t("overview.metric.cacheHit"),
      value: formatPercent(hitRatio),
      progressPct: hitPct ?? undefined,
      tone: hitRatio !== null && hitRatio >= 0.4 ? "ok" : "neutral",
      state: hitPct !== null ? "ready" : "pending",
    },
  ], [sidecarStatus?.running, live, status, hitRatio, hitPct, t]);

  const secondaryMetrics: ExtMetricStripItem[] = useMemo(() => [
    {
      metricKey: "clients",
      label: t("overview.metric.clients"),
      value: serviceOffline ? t("common.none") : onlineClients.toLocaleString(),
      unit: serviceOffline ? undefined : t("overview.metric.clientsUnit"),
      tone: onlineClients > 0 ? "ok" : "neutral",
      state: serviceOffline ? "pending" : "ready",
    },
    {
      metricKey: "segments",
      label: t("overview.metric.segments"),
      value: serviceOffline ? t("common.none") : (stats?.total_segments ?? live?.window_1m?.segments ?? 0).toLocaleString(),
      unit: serviceOffline ? undefined : t("overview.metric.segmentsUnit"),
      tone: "neutral",
      state: serviceOffline ? "pending" : "ready",
    },
    {
      metricKey: "pending",
      label: t("overview.metric.pendingTerms"),
      value: serviceOffline ? t("common.none") : (status?.glossary?.pending ?? 0).toLocaleString(),
      unit: serviceOffline ? undefined : t("overview.metric.pendingUnit"),
      tone: (status?.glossary?.pending ?? 0) > 0 ? "warn" : "neutral",
      state: serviceOffline ? "pending" : "ready",
    },
  ], [live, status, onlineClients, stats, serviceOffline, t]);

  const channelRows: ChannelHealthRow[] = useMemo(() => {
    const healthMap = live?.route_health ?? status?.route_health ?? {};
    return (status?.channels ?? []).map((ch) => {
      const h = healthMap[ch.id];
      const latencyMs = typeof h?.last_latency_ms === "number" ? h.last_latency_ms : null;
      return {
        id: ch.id,
        label: ch.label || ch.id,
        model: ch.model || t("common.none"),
        state: ch.enabled ? (h?.state ?? "ok") : "disabled",
        latency: latencyMs !== null ? `${latencyMs} ms` : t("common.none"),
        latencyMs,
        error: h?.last_error ?? "",
      };
    });
  }, [live, status, t]);

  const channelColumns: ExtDataTableColumn<ChannelHealthRow>[] = useMemo(() => [
    { key: "label", header: t("channels.col.label"), width: "minmax(0, 24fr)", sortValue: (r) => r.label, render: (r) => r.label },
    { key: "model", header: t("channels.col.model"), width: "minmax(0, 26fr)", mono: true, sortValue: (r) => r.model, render: (r) => r.model },
    {
      key: "state",
      header: t("channels.col.health"),
      width: "minmax(0, 16fr)",
      sortValue: (r) => r.state,
      render: (r) => <ExtStatusBadge tone={routeTone(r.state)} label={statusLabel(r.state, t)} />,
    },
    {
      key: "latency",
      header: t("overview.col.latency"),
      width: "minmax(0, 14fr)",
      mono: true,
      sortValue: (r) => r.latencyMs ?? Number.MAX_SAFE_INTEGER,
      render: (r) => r.latency,
    },
    { key: "error", header: t("overview.col.detail"), width: "minmax(0, 20fr)", render: (r) => r.error || t("common.none") },
  ], [t]);

  const statsColumns: ExtDataTableColumn<StatsClientRow>[] = useMemo(() => [
    { key: "client", header: t("overview.col.client"), width: "minmax(0, 26fr)", sortValue: (c) => c.display_name || c.client_key, render: (c) => c.display_name || c.client_key },
    { key: "seg", header: t("overview.col.segments"), width: "minmax(0, 16fr)", mono: true, sortValue: (c) => c.total_segments, render: (c) => c.total_segments.toLocaleString() },
    { key: "ok", header: t("overview.col.successRate"), width: "minmax(0, 18fr)", mono: true, sortValue: (c) => c.success_rate ?? -1, render: (c) => formatPercent(c.success_rate) },
    { key: "hit", header: t("overview.metric.cacheHit"), width: "minmax(0, 18fr)", mono: true, sortValue: (c) => c.cache_hit_rate ?? -1, render: (c) => formatPercent(c.cache_hit_rate) },
    { key: "p50", header: t("overview.col.latency"), width: "minmax(0, 22fr)", mono: true, sortValue: (c) => c.p50_ms, render: (c) => `${c.p50_ms} ms` },
  ], [t]);

  const recentColumns: ExtDataTableColumn<LiveRecentSegment>[] = useMemo(() => [
    { key: "client", header: t("overview.col.client"), width: "minmax(0, 20fr)", sortValue: (r) => r.client_label || r.client_type, render: (r) => r.client_label || r.client_type },
    { key: "route", header: t("overview.col.route"), width: "minmax(0, 18fr)", sortValue: (r) => r.route_id, render: (r) => r.route_id },
    { key: "model", header: t("overview.col.model"), width: "minmax(0, 24fr)", mono: true, sortValue: (r) => r.model || "", render: (r) => r.model || t("common.none") },
    { key: "kind", header: t("overview.col.sourceKind"), width: "minmax(0, 14fr)", sortValue: (r) => r.source_kind, render: (r) => r.source_kind },
    { key: "ms", header: t("overview.col.latency"), width: "minmax(0, 12fr)", mono: true, sortValue: (r) => r.duration_ms, render: (r) => `${r.duration_ms} ms` },
    {
      key: "err",
      header: t("common.status"),
      width: "minmax(0, 12fr)",
      sortValue: (r) => (r.error ? 1 : 0),
      render: (r) => <ExtStatusBadge tone={r.error ? "danger" : "ok"} label={r.error ? t("status.error") : t("status.healthy")} />,
    },
  ], [t]);

  const sortedChannelRows = useMemo(() => sortRows(channelRows, channelColumns, channelSort), [channelRows, channelColumns, channelSort]);
  const sortedStatsRows = useMemo(() => sortRows(stats?.clients ?? [], statsColumns, statsSort), [stats?.clients, statsColumns, statsSort]);
  const recentRows = useMemo(() => (live?.recent_segments ?? []).slice(0, 20), [live?.recent_segments]);
  const sortedRecentRows = useMemo(() => sortRows(recentRows, recentColumns, recentSort), [recentRows, recentColumns, recentSort]);

  const runRuntime = async (action: "start" | "stop" | "restart" | "fallback-cpu") => {
    setBusyAction(action);
    setBanner(null);
    try {
      await api.runtimeControl(action);
      onToast?.(t("overview.runtimeActionDone"), "ok");
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const runtimeDisabledReason = (action: "start" | "stop" | "restart" | "fallback-cpu"): string | undefined => {
    if (busyAction && busyAction !== action) return t("overview.runtimeBusy");
    if (serviceOffline) return t("err.serviceNotRunning");
    if (action === "start" && engineRunning) return t("local.disabled.alreadyRunning");
    if (action === "stop" && !engineRunning) return t("local.disabled.notRunning");
    return undefined;
  };

  const extDir = sidecarStatus?.extension_dir || status?.extension?.directory || "";
  const inferUrl = sidecarStatus?.url || status?.endpoint || "";

  if (!sidecarStatus) {
    return (
      <div className="ms-stack-sm">
        <div className="ms-header">
          <div>
            <h2 className="ms-title">{t("overview.title")}</h2>
            <p className="ms-subtitle">{t("overview.subtitle")}</p>
          </div>
          <ExtButton size="sm" icon="refresh" variant="secondary" onClick={() => void onRefresh()}>
            {t("common.refresh")}
          </ExtButton>
        </div>
        <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />
        <ExtSkeletonPanel variant="rows" rows={5} />
      </div>
    );
  }

  return (
    <div className="ms-stack-sm">
      <div className="ms-header">
        <div>
          <h2 className="ms-title">{t("overview.title")}</h2>
          <p className="ms-subtitle">{t("overview.subtitle")}</p>
        </div>
        <ExtButton size="sm" icon="refresh" variant="secondary" onClick={() => void onRefresh()}>
          {t("common.refresh")}
        </ExtButton>
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />
      <div className="ms-stack-sm">
        <ExtMetricStrip items={primaryMetrics} ariaLabel={t("overview.title")} />
        <ExtMetricStrip items={secondaryMetrics} ariaLabel={t("overview.statsSection")} />
      </div>

      <div className="ms-card ms-card-compact">
        <div className="ms-row-between">
          <div className="ms-row">
            <h3 className="ms-section-title">{t("overview.runtimeSection")}</h3>
            <ExtStatusBadge
              tone={routeTone(status?.status?.state)}
              label={statusLabel(status?.status?.state, t)}
            />
          </div>
          <div className="ms-row">
            <ExtButton
              size="sm"
              icon="play"
              variant="secondary"
              disabled={serviceOffline || engineRunning || (busyAction !== null && busyAction !== "start")}
              disabledReason={runtimeDisabledReason("start")}
              busy={busyAction === "start"}
              onClick={() => void runRuntime("start")}
            >
              {t("overview.runtimeStart")}
            </ExtButton>
            <ExtButton
              size="sm"
              icon="stop"
              variant="secondary"
              disabled={serviceOffline || !engineRunning || (busyAction !== null && busyAction !== "stop")}
              disabledReason={runtimeDisabledReason("stop")}
              busy={busyAction === "stop"}
              onClick={() => void runRuntime("stop")}
            >
              {t("overview.runtimeStop")}
            </ExtButton>
            <ExtButton
              size="sm"
              icon="refresh"
              variant="secondary"
              disabled={serviceOffline || (busyAction !== null && busyAction !== "restart")}
              disabledReason={runtimeDisabledReason("restart")}
              busy={busyAction === "restart"}
              onClick={() => void runRuntime("restart")}
            >
              {t("overview.runtimeRestart")}
            </ExtButton>
            <ExtButton
              size="sm"
              variant="secondary"
              disabled={serviceOffline || (busyAction !== null && busyAction !== "fallback-cpu")}
              disabledReason={runtimeDisabledReason("fallback-cpu")}
              busy={busyAction === "fallback-cpu"}
              onClick={() => void runRuntime("fallback-cpu")}
            >
              {t("overview.runtimeFallbackCpu")}
            </ExtButton>
          </div>
        </div>
        {status?.status?.model ? (
          <div className="ms-kv-inline">
            <span className="ms-kv-inline-label">{t("overview.col.model")}</span>
            <span className="ms-mono">{status.status.model}</span>
          </div>
        ) : null}
      </div>

      <div className="ms-card ms-card-compact">
        <h3 className="ms-section-title">{t("overview.channelsSection")}</h3>
        <div className="ms-table-wrap">
          <ExtDataTable
            columns={channelColumns}
            rows={sortedChannelRows}
            getRowId={(r) => r.id}
            sort={channelSort}
            onSortChange={setChannelSort}
            hideHeaderWhenEmpty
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
            columns={statsColumns}
            rows={sortedStatsRows}
            getRowId={(c) => c.client_key}
            sort={statsSort}
            onSortChange={setStatsSort}
            loading={statsLoading}
            hideHeaderWhenEmpty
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
            rows={sortedRecentRows}
            getRowId={(r) => `${r.ts}-${r.route_id}-${r.duration_ms}-${r.client_type}-${r.model}-${r.source_kind}`}
            sort={recentSort}
            onSortChange={setRecentSort}
            hideHeaderWhenEmpty
            compact
            expandRowLabel={(_r, expanded) => t(expanded ? "common.collapseDetails" : "common.expandDetails")}
            expandedRowRender={(r) => (
              <div className="ms-stack-sm">
                <ExtKeyValueRow label={t("overview.col.route")} value={r.route_id || t("common.none")} mono />
                <ExtKeyValueRow label={t("overview.col.model")} value={r.model || t("common.none")} mono />
                <ExtKeyValueRow label={t("tasks.col.updated")} value={<ExtRelativeTime iso={r.ts || undefined} />} />
                <ExtKeyValueRow label={t("overview.col.detail")} value={r.error || t("status.healthy")} tone={r.error ? "danger" : "ok"} />
              </div>
            )}
            empty={<div className="ms-table-empty">{t("common.empty")}</div>}
          />
        </div>
      </div>

      <div className="ms-card ms-card-compact">
        <ExtDisclosure title={t("overview.devDetails")} defaultOpen={false}>
          <ExtInspectorSection title={t("overview.devDetails")}>
            <ExtKeyValueRow
              label={t("overview.inferUrl")}
              value={
                inferUrl ? (
                  <ExtCopyPill
                    value={inferUrl}
                    tone="neutral"
                    onActivate={() => {
                      void copyToClipboard(inferUrl).then((ok) => {
                        if (ok) onToast?.(t("common.copied"), "ok");
                      });
                    }}
                  />
                ) : (
                  t("common.none")
                )
              }
            />
            <ExtKeyValueRow
              label={t("overview.extensionDir")}
              value={extDir ? <ExtPathChip path={extDir} tone="text" size="caption" /> : t("common.none")}
            />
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
    </div>
  );
}
