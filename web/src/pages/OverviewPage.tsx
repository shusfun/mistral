import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Button,
  FeedbackBanner,
  IconChevronRight,
  SettingGroup,
  SettingRow,
  feedbackStore,
  resolveError,
  runTracked,
  useFeedbackStore,
} from "@shared/design-system";
import { formatRelative, formatRelativeTitle } from "@shared/design-system/format";
import { api, isDesktopMode, nativeCommand } from "../api";
import { OperationProgress } from "../components/OperationProgress";
import { StatsCard } from "../components/StatsCard";
import { computeRouteMetrics, type RouteRowLike } from "./channels/channel-route";
import { toUiLang, type ManagerLocale } from "../i18n";
import { useLiveSnapshot } from "../live-context";
import { createStatsRefreshController, type StatsRefreshController } from "../live-data";
import { LOCAL_ROUTE_ID, type RouteHealth } from "../llm-types";
import { pickDeploymentFallbackOp } from "../deployment-ops";
import { resolveTaskTriggerError } from "../long-task";
import { formatOperationKind } from "../operation-labels";
import {
  formatBackendDecisionNote,
  hasActiveRouteCooldown,
  readRecentCollapsed,
  resolveRuntimeFaultReason,
  writeRecentCollapsed,
} from "../overview-view";
import type {
  LiveSnapshot,
  OperationItem,
  RouteId,
  StatsResponse,
  StatsWindow,
  StatusResponse,
} from "../types";
import { FaultBanner } from "../ui/fault-banner";
import { Tag } from "../ui/primitives";
import { ChannelHealthSection, buildChannelHealthRows } from "./overview/ChannelHealthSection";
import { HeroSection } from "./overview/HeroSection";
import { MetricsStrip } from "./overview/MetricsStrip";
import { RecentActivitySection } from "./overview/RecentActivitySection";
import { resolveOverviewHero } from "./overview/hero-model";
import { clampRelativeNow } from "./overview/recent-model";
import "./overview/overview.css";

export function OverviewPage({
  data,
  live: liveProp,
  sseConnected = false,
  locale,
  active = true,
  onRefresh,
  onNavigate,
}: {
  data: StatusResponse;
  live?: LiveSnapshot | null;
  sseConnected?: boolean;
  locale: ManagerLocale;
  active?: boolean;
  onRefresh: () => Promise<void>;
  onNavigate: (route: RouteId, subPath?: string) => void;
}) {
  const ctxLive = useLiveSnapshot();
  const live = liveProp !== undefined ? liveProp : ctxLive;
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";

  const [todayStats, setTodayStats] = useState<StatsResponse | null>(null);
  const [statsWindowKey, setStatsWindowKey] = useState<StatsWindow>("today");
  const [recentCollapsed, setRecentCollapsed] = useState<boolean>(() => readRecentCollapsed());
  const [showAllRoutes, setShowAllRoutes] = useState(false);
  const [pageVisible, setPageVisible] = useState(
    () => typeof document === "undefined" || !document.hidden,
  );
  const [now, setNow] = useState(() => Date.now());
  const todayRefreshCtrlRef = useRef<StatsRefreshController | null>(null);
  const todayFetchSeqRef = useRef(0);
  const todayFetchAbortRef = useRef<AbortController | null>(null);
  const statsWindowKeyRef = useRef<StatsWindow>(statsWindowKey);
  statsWindowKeyRef.current = statsWindowKey;

  useEffect(() => {
    const onVisibility = () => setPageVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    const ctrl = createStatsRefreshController({
      onFetch: () => {
        if (statsWindowKeyRef.current === "today") return;
        todayFetchAbortRef.current?.abort();
        const ac = new AbortController();
        todayFetchAbortRef.current = ac;
        const seq = ++todayFetchSeqRef.current;
        void api<StatsResponse>("/api/v1/stats?window=today", undefined, {
          signal: ac.signal,
          silent: true,
        })
          .then((res) => {
            if (seq === todayFetchSeqRef.current) setTodayStats(res);
          })
          .catch(() => {
            // non-fatal silent background refresh
          });
      },
    });
    todayRefreshCtrlRef.current = ctrl;
    return () => {
      todayFetchAbortRef.current?.abort();
      ctrl.dispose();
      todayRefreshCtrlRef.current = null;
    };
  }, []);

  const isOverviewVisible = active && pageVisible;
  useEffect(() => {
    todayRefreshCtrlRef.current?.onActive(isOverviewVisible && statsWindowKey !== "today");
  }, [isOverviewVisible, statsWindowKey]);

  useEffect(() => {
    if (statsWindowKey === "today") {
      todayRefreshCtrlRef.current?.onVersion(live?.stats_version, false);
      return;
    }
    todayRefreshCtrlRef.current?.onVersion(live?.stats_version, isOverviewVisible);
  }, [live?.stats_version, isOverviewVisible, statsWindowKey]);

  const st = data.status;
  const ready = Boolean(data.settings.engine) && Boolean(data.model_revision);
  const isCooldown = st.state === "cooldown";
  const isFailed = st.state === "failed";
  const health: Record<string, RouteHealth> = data.route_health || {};
  const channels = data.channels || [];
  const routeOrder = data.route_order || [LOCAL_ROUTE_ID];
  const recentSegments = live?.recent_segments || [];

  const needsCooldownTimer = hasActiveRouteCooldown({
    localState: st.state,
    localCooldownUntil: st.cooldown_until,
    health,
    now,
  });

  useEffect(() => {
    if (!active || !pageVisible) return;
    setNow(Date.now());
    const intervalMs = needsCooldownTimer ? 1000 : 30_000;
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [active, pageVisible, needsCooldownTimer]);

  useEffect(() => {
    if (live) setNow(Date.now());
  }, [live]);

  const toggleRecentCollapsed = () => {
    setRecentCollapsed((prev) => {
      const next = !prev;
      writeRecentCollapsed(next);
      return next;
    });
  };

  const defaultDep = data.deployments.find((d) => d.default) || null;
  const fallbackOp = pickDeploymentFallbackOp(data.operations, defaultDep);

  const handleCancelOp = (op: OperationItem) =>
    runTracked({ key: `op:cancel:${op.id}`, scope: "overview", lang: uiLang }, async () => {
      await api("/api/v1/tasks/cancel", { id: op.id });
      await onRefresh();
    });

  const handleRuntimeAction = (action: "start" | "stop" | "restart" | "fallback-cpu") =>
    runTracked({ key: `overview:${action}`, scope: "overview", lang: uiLang }, async () => {
      try {
        feedbackStore.clearBanner("overview");
        if (action === "fallback-cpu") {
          await api("/api/v1/runtime/fallback-cpu", { id: "" });
        } else {
          await api(`/api/v1/runtime/${action}`, {});
        }
        await onRefresh();
      } catch (err) {
        const resolved = resolveTaskTriggerError(err, uiLang);
        if (!resolved.cancelled) {
          feedbackStore.setBanner("overview", {
            tone: "error",
            message: resolved.message,
            detail: resolved.detail,
          });
        }
      }
    });

  const handleQuickTest = () =>
    runTracked({ key: "overview:test", scope: "overview", lang: uiLang }, async () => {
      const started = performance.now();
      const res = await api<{ segments: { translation?: string }[] }>("/api/v1/translate", {
        text: "Local inference keeps your reading fast and private.",
        routing: "local-only",
        target_lang: "zh-CN",
      });
      const elapsed = Math.round(performance.now() - started);
      const out = res.segments?.[0]?.translation || "";
      feedbackStore.setBanner("overview", {
        tone: "success",
        message: en
          ? `Local model works (${elapsed} ms): "${out}"`
          : `本地模型可用（${elapsed} ms）：「${out}」`,
      });
      await onRefresh();
    });

  const openWebUI = async () => {
    if (isDesktopMode) await nativeCommand("open-ui", "");
    else window.open("/ui", "_blank", "noopener,noreferrer");
  };

  const hero = resolveOverviewHero({
    routeOrder,
    channels,
    health,
    primaryRoute: data.primary_route,
    now,
    en,
  });
  const backendDecisionNote = formatBackendDecisionNote(data.backend_decision, en);

  const routeRows: RouteRowLike[] = routeOrder
    .map((id): RouteRowLike | null => {
      if (id === LOCAL_ROUTE_ID) return { id, inRoute: true };
      const ch = channels.find((c) => c.id === id);
      return ch ? { id, inRoute: true, channel: ch } : null;
    })
    .filter((r): r is RouteRowLike => r !== null);

  const routeMetrics = computeRouteMetrics(routeRows, {
    localDeployed: ready,
    primaryRoute: data.primary_route,
  });

  const channelHealthRows = buildChannelHealthRows({
    data,
    routeRows,
    orderLabels: routeMetrics.orderLabels,
    health,
    ready,
    now,
    locale,
    uiLang,
  });

  const grants = data.extension?.grants || [];
  const online = grants.filter((g) => g.online);
  const lastSeenIso = grants
    .map((g) => g.last_used_at)
    .filter(Boolean)
    .sort()
    .pop();

  return (
    <section class="panel mg-section ov-page">
      {data.recovered_from_backup ? (
        <FaultBanner
          tone="attention"
          reason={
            en
              ? "Settings were damaged and restored from backup."
              : "设置文件损坏，已自动从备份恢复。"
          }
        />
      ) : null}
      {data.evicted_deployments && data.evicted_deployments.length > 0 ? (
        <FaultBanner
          tone="attention"
          reason={
            en
              ? `Idle deployments stopped to free memory: ${data.evicted_deployments.join(", ")}`
              : `为腾出内存，已停止空闲实例：${data.evicted_deployments.join("、")}`
          }
        />
      ) : null}

      <FeedbackBanner scope="overview" lang={uiLang} />

      {fallbackOp && fallbackOp.state !== "success" ? (
        <OperationProgress
          op={fallbackOp}
          kindLabel={formatOperationKind("fallback_cpu", uiLang)}
          lang={uiLang}
          busyCancel={store.isBusy(`op:cancel:${fallbackOp.id}`)}
          busyRetry={store.isBusy("overview:fallback-cpu")}
          onCancel={
            fallbackOp.state === "running" ? () => void handleCancelOp(fallbackOp) : undefined
          }
          onRetry={
            fallbackOp.state === "failed" ||
            fallbackOp.state === "interrupted" ||
            fallbackOp.state === "cancelled"
              ? () => void handleRuntimeAction("fallback-cpu")
              : undefined
          }
        />
      ) : null}

      {st.error && ready ? (
        <FaultBanner
          tone={isCooldown ? "attention" : "fault"}
          reason={resolveRuntimeFaultReason(st, (code) => resolveError(code, uiLang).message)}
          action={
            (isFailed || isCooldown) && data.selected_backend !== "cpu"
              ? {
                  label: en ? "Use CPU instead" : "改用 CPU",
                  onClick: () => void handleRuntimeAction("fallback-cpu"),
                }
              : undefined
          }
        />
      ) : null}

      <HeroSection hero={hero} note={backendDecisionNote} uiLang={uiLang} onNavigate={onNavigate} />

      <MetricsStrip live={live} todayStats={todayStats} uiLang={uiLang} />

      <ChannelHealthSection
        rows={channelHealthRows}
        showAllRoutes={showAllRoutes}
        onToggleShowAll={() => setShowAllRoutes((v) => !v)}
        ready={ready}
        localState={st.state}
        busyMap={{
          start: store.isBusy("overview:start"),
          stop: store.isBusy("overview:stop"),
          restart: store.isBusy("overview:restart"),
          test: store.isBusy("overview:test"),
        }}
        uiLang={uiLang}
        onNavigate={onNavigate}
        onRuntimeAction={(action) => void handleRuntimeAction(action)}
        onQuickTest={handleQuickTest}
        onOpenWebUI={() => void openWebUI()}
      />

      <RecentActivitySection
        recentSegments={recentSegments}
        channels={channels}
        inflightCoalesced={live?.inflight_coalesced}
        collapsed={recentCollapsed}
        now={now}
        uiLang={uiLang}
        onToggleCollapsed={toggleRecentCollapsed}
      />

      <StatsCard
        active={active}
        locale={locale}
        channels={channels}
        statsVersion={live?.stats_version}
        sseConnected={sseConnected}
        onTodayStats={setTodayStats}
        onWindowChange={setStatsWindowKey}
      />

      <SettingGroup
        title={en ? "Clients" : "客户端"}
        actions={
          <Button size="sm" variant="ghost" onClick={() => onNavigate("connection")}>
            {en ? "Manage" : "管理"}
            <IconChevronRight size={14} />
          </Button>
        }
      >
        <SettingRow
          title={
            grants.length
              ? en
                ? `${grants.length} paired · ${online.length} online`
                : `已配对 ${grants.length} 个 · ${online.length} 个在线`
              : en
                ? "No clients yet"
                : "还没有客户端"
          }
          description={
            grants.length
              ? online.length
                ? online.map((g) => g.display_name || (g.client_type === "t3_powertools" ? "T3 PowerTools" : en ? "Browser extension" : "浏览器扩展")).join("、")
                : (
                    <span title={formatRelativeTitle(lastSeenIso, uiLang)}>
                      {`${en ? "Last seen" : "最近在线"}：${formatRelative(lastSeenIso, uiLang, clampRelativeNow(now, lastSeenIso))}`}
                    </span>
                  )
              : en
                ? "Pair the browser extension or T3 PowerTools to translate pages through mistral."
                : "配对浏览器扩展或 T3 PowerTools 后，网页翻译会走 mistral。"
          }
        >
          {data.extension?.bundle_version ? (
            <Tag
              title={
                en
                  ? "Bundled browser extension version shipped with mistral"
                  : "mistral 随附的轻译浏览器扩展版本"
              }
            >
              {en
                ? `Bundled ext v${data.extension.bundle_version}`
                : `随附扩展 v${data.extension.bundle_version}`}
            </Tag>
          ) : null}
        </SettingRow>
      </SettingGroup>
    </section>
  );
}
