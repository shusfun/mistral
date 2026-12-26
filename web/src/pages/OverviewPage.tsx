import { useEffect, useRef, useState } from "preact/hooks";
import {
  Button,
  FeedbackBanner,
  IconChevronRight,
  IconExternalLink,
  IconPlay,
  IconRefresh,
  IconSquare,
  IconTranslate,
  MetricGrid,
  SettingGroup,
  SettingRow,
  feedbackStore,
  formatBytes,
  resolveError,
  runTracked,
  useFeedbackStore,
} from "@shared/design-system";
import { api, isDesktopMode, nativeCommand } from "../api";
import { OperationProgress } from "../components/OperationProgress";
import { StatsCard } from "../components/StatsCard";
import { classifyChannelErrorTone } from "./channels/channel-errors";
import {
  computeRouteMetrics,
  deriveChannelStatus,
  deriveLocalStatus,
  isLocalStandby,
  isRouteParticipating,
  pickLastTest,
  type RouteRowLike,
} from "./channels/channel-route";
import { formatBackend, formatRuntimeState, formatStage, t, toUiLang, type ManagerLocale } from "../i18n";
import { useLiveSnapshot } from "../live-context";
import { createStatsRefreshController, type StatsRefreshController } from "../live-data";
import { countdown, formatCount, relativeTime } from "../llm-api";
import { LOCAL_ROUTE_ID, type RouteHealth } from "../llm-types";
import {
  pickDeploymentFallbackOp,
  resolveTaskTriggerError,
} from "../long-task";
import { formatOperationKind } from "../operation-labels";
import {
  classifyRouteIssue,
  formatCacheHitRate,
  formatLatencyValue,
  formatLiveActivityTime,
  formatLiveSyncLabel,
  formatMergedInflightText,
  formatRecentClientLabel,
  formatRemainingCountdown,
  formatRouteRepairTarget,
  formatSourceKindLabel,
  formatThrottleText,
  formatTodayStatsMetric,
  hasActiveRouteCooldown,
  readRecentCollapsed,
  resolveOverviewHeaderState,
  resolveOverviewMode,
  selectOverviewRouteRows,
  writeRecentCollapsed,
  type RouteIssueLevel,
} from "../overview-view";
import type {
  LiveRecentSegment,
  LiveSnapshot,
  OperationItem,
  RouteId,
  StatsResponse,
  StatsWindow,
  StatusResponse,
} from "../types";
import { DataTable, type Column } from "../ui/data-table";
import {
  EmptyState,
  Meter,
  PageHeader,
  Section,
  StatusDot,
  Tag,
  type Tone,
} from "../ui/primitives";

interface OverviewRouteItem {
  id: string;
  name: string;
  model: string;
  tone: Tone;
  text: string;
  detail: string;
  tooltip?: string;
  participating: boolean;
  isPrimary: boolean;
  orderLabel: string;
  active: number;
  limit: number;
  waiting: number;
  issueLevel: RouteIssueLevel;
}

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

  const [testSample, setTestSample] = useState<{ latencyMs: number; output: string } | null>(null);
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
    const onVisibility = () => {
      setPageVisible(!document.hidden);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // 当下方统计卡切到非 today 窗口时，顶部「今日翻译」仍随 stats_version 防抖静默刷新。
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
            if (seq === todayFetchSeqRef.current) {
              setTodayStats(res);
            }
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
  const hasEngine = Boolean(data.settings.engine);
  const hasModel = Boolean(data.model_revision);
  const ready = hasEngine && hasModel;
  const isRunning = st.state === "running";
  const isTransitioning = st.state === "starting" || st.state === "loading";
  const isCooldown = st.state === "cooldown";
  const isFailed = st.state === "failed";

  const mode = resolveOverviewMode(data.primary_route);
  const syncLabel = formatLiveSyncLabel(sseConnected, en);
  const health: Record<string, RouteHealth> = data.route_health || {};
  const channels = data.channels || [];

  const needsCooldownTimer = hasActiveRouteCooldown({
    localState: st.state,
    localCooldownUntil: st.cooldown_until,
    health,
    now,
  });

  // 冷却倒计时：仅存在未过期冷却/并发降档且页面可见激活时启动 1 秒本地计时器，无任何网络请求。
  useEffect(() => {
    if (!active || !pageVisible || !needsCooldownTimer) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [active, pageVisible, needsCooldownTimer]);

  const toggleRecentCollapsed = () => {
    setRecentCollapsed((prev) => {
      const next = !prev;
      writeRecentCollapsed(next);
      return next;
    });
  };

  const stateTone: Tone = !ready
    ? "off"
    : isRunning
      ? "ok"
      : isFailed || isCooldown
        ? "error"
        : isTransitioning
          ? "busy"
          : "off";
  const stateText = !ready
    ? en
      ? "Runtime & model not downloaded"
      : "未下载运行时和模型"
    : isTransitioning
      ? formatStage(locale, st.stage) || formatRuntimeState(locale, st.state)
      : formatRuntimeState(locale, st.state);

  const backendCode = (st.backend || data.selected_backend || "").toUpperCase();
  const defaultDep = data.deployments.find((d) => d.default) || null;
  const fallbackOp = pickDeploymentFallbackOp(data.operations, defaultDep);
  const fallbackRunning = fallbackOp?.state === "running";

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
      setTestSample({ latencyMs: elapsed, output: out });
      feedbackStore.setBanner("overview", {
        tone: "success",
        message: en ? `Local model works (${elapsed} ms): "${out}"` : `本地模型可用（${elapsed} ms）：「${out}」`,
      });
      await onRefresh();
    });

  const openWebUI = async () => {
    if (isDesktopMode) await nativeCommand("open-ui", "");
    else window.open("/ui", "_blank", "noopener,noreferrer");
  };

  // 短错误原因：截断在首个标点或括号前，完整文案放 title tooltip，避免表格横向溢出。
  const compactReason = (raw: string): string =>
    raw.split(/[，。,；;（(]|\.\s+|\.$/)[0].trim() || raw.trim();
  // 构建路由列表（完全基于后端 route_order + route_health + primary_route）
  const routeOrder = data.route_order || [LOCAL_ROUTE_ID];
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

  const primaryId = data.primary_route?.id || "";

  const allRoutes: OverviewRouteItem[] = routeRows.map((row) => {
    const participating = isRouteParticipating(row, ready);
    const rh = health[row.id];
    const isPrimary = mode !== "none" && Boolean(primaryId) && row.id === primaryId;
    const activeCount = typeof rh?.active === "number" && Number.isFinite(rh.active) ? Math.max(0, rh.active) : 0;
    const limitCount =
      typeof rh?.concurrency_limit === "number" && Number.isFinite(rh.concurrency_limit) && rh.concurrency_limit > 0
        ? Math.floor(rh.concurrency_limit)
        : 0;
    const waitingCount = typeof rh?.waiting === "number" && Number.isFinite(rh.waiting) ? Math.max(0, rh.waiting) : 0;
    const throttledText = formatThrottleText(rh?.limit_cooldown_until, now, en);

    if (row.id === LOCAL_ROUTE_ID) {
      const local = deriveLocalStatus({
        hasModel,
        hasEngine,
        autoStart: Boolean(data.settings.auto_start),
        state: st.state,
        stateLabel: isTransitioning
          ? formatStage(locale, st.stage) || formatRuntimeState(locale, st.state)
          : formatRuntimeState(locale, st.state),
        error: st.error,
        health: rh,
        backend: st.backend || data.selected_backend,
        standby: isLocalStandby({
          rows: routeRows,
          health,
          localDeployed: ready,
          localState: st.state,
          primaryRoute: data.primary_route,
        }),
        now,
        en,
      });
      let tone: Tone = local.tone;
      let text = local.text;
      let detail = "";
      if (tone === "error") {
        detail = local.sub ? compactReason(local.sub) : en ? "Action required" : "需处理";
      } else if (rh?.state === "cooldown") {
        const hasFutureUntil = Boolean(formatRemainingCountdown(rh.until, now));
        detail = [
          hasFutureUntil
            ? en
              ? "Recovering automatically"
              : "自动冷却恢复中"
            : en
              ? "Cooling down"
              : "冷却恢复中",
          throttledText,
        ]
          .filter(Boolean)
          .join(" · ");
      } else if (rh?.state === "half_open") {
        text = rh.probing ? (en ? "Probing" : "探测中") : local.text;
        detail = rh.probing
          ? en
            ? "Half-open probe running"
            : "半开探测进行中"
          : en
            ? "Waiting for probe"
            : "等待半开探测";
      } else if (throttledText) {
        tone = "warn";
        detail = throttledText;
      } else if (isRunning) {
        detail = backendCode || (en ? "Running" : "运行中");
      } else if (mode === "cloud" && participating) {
        detail = en ? "Standby · starts when needed" : "备用 · 用到时才启动";
      } else if (!participating) {
        detail = en ? "Not installed" : "未安装";
      }
      const issueLevel = classifyRouteIssue({ tone, health: rh, participating }, now);
      return {
        id: row.id,
        name: en ? "Local model" : "本地模型",
        model: data.settings.model || "",
        tone,
        text,
        detail,
        tooltip: local.detail,
        participating,
        isPrimary,
        orderLabel: routeMetrics.orderLabels[row.id] ?? "–",
        active: activeCount,
        limit: limitCount,
        waiting: waitingCount,
        issueLevel,
      };
    }

    const ch = row.channel!;
    const derived = deriveChannelStatus({
      channel: ch,
      inRoute: row.inRoute,
      health: rh,
      lastTest: pickLastTest(ch),
      now,
      en,
    });
    let tone: Tone = derived.tone;
    let text = derived.text;
    let detail = "";
    if (!participating) {
      detail = en ? "Not in active route" : "未加入当前路由";
    } else if (tone === "error") {
      if (!ch.has_key) {
        detail = en ? "Key missing" : "缺少 Key";
      } else {
        const errCode = rh?.last_error || "";
        const fullErr = errCode ? resolveError(errCode, uiLang).message : derived.text;
        detail = `${compactReason(fullErr)}${en ? " · fix needed" : " · 需处理"}`;
      }
    } else if (rh?.state === "cooldown") {
      const hasFutureUntil = Boolean(formatRemainingCountdown(rh.until, now));
      detail = [
        hasFutureUntil
          ? en
            ? "Recovering automatically"
            : "自动冷却恢复中"
          : en
            ? "Cooling down"
            : "冷却恢复中",
        throttledText,
      ]
        .filter(Boolean)
        .join(" · ");
    } else if (rh?.state === "half_open") {
      text = rh.probing ? (en ? "Probing" : "探测中") : derived.text;
      detail = rh.probing
        ? en
          ? "Half-open probe running"
          : "半开探测进行中"
        : en
          ? "Waiting for probe"
          : "等待半开探测";
    } else if (throttledText) {
      tone = "warn";
      detail = throttledText;
    } else if (mode === "local" && participating) {
      detail = en ? "Backup cloud · fallback" : "备用云端 · 按需回退";
    }
    const issueLevel = classifyRouteIssue({ tone, health: rh, participating }, now);
    return {
      id: row.id,
      name: ch.label,
      model: ch.kind === "deepl" ? "DeepL" : ch.model || "",
      tone,
      text,
      detail,
      tooltip: derived.detail,
      participating,
      isPrimary,
      orderLabel: routeMetrics.orderLabels[row.id] ?? "–",
      active: activeCount,
      limit: limitCount,
      waiting: waitingCount,
      issueLevel,
    };
  });

  const routeSelection = selectOverviewRouteRows(allRoutes, 5);
  const displayedRoutes = showAllRoutes ? allRoutes : routeSelection.visible;

  const errorRouteCount = allRoutes.filter((r) => r.issueLevel === "error").length;
  const warnRouteCount = allRoutes.filter((r) => r.issueLevel === "warn").length;

  // 实时指标数据源（不新增任何轮询）
  const w1m = live?.window_1m;
  const ts = data.translation_store;
  const cacheSource = live?.store_cache ?? (ts ? { lookups: ts.lookups, hits: ts.hits } : null);
  const inflightCoalescedText = formatMergedInflightText(live?.inflight_coalesced, en);
  const recentSegments = live?.recent_segments || [];
  const activeDeployments = data.deployments.filter((d) => d.status.state === "running").length;

  const primaryRow = mode !== "none" ? allRoutes.find((r) => r.isPrimary) || null : null;
  const primaryActive = primaryRow ? primaryRow.active : 0;
  const primaryLimit = primaryRow ? primaryRow.limit : 0;
  const primaryWaiting = primaryRow ? primaryRow.waiting : 0;
  const primaryLabel =
    data.primary_route?.label ||
    (mode === "local" ? (en ? "Local model" : "本地模型") : primaryRow?.name || "");

  const headerState = resolveOverviewHeaderState({
    routeOrder,
    channels,
    health,
    primaryRoute: data.primary_route,
    primaryRowText: primaryRow?.text,
    primaryRowTone: primaryRow?.tone,
    stateText,
    stateTone,
    en,
  });
  const headerTone: Tone = headerState.tone;
  const headerStatusText = headerState.statusText;
  const headerDescription = headerState.description;

  const todayRequests =
    todayStats && typeof todayStats.total_requests === "number" && Number.isFinite(todayStats.total_requests)
      ? todayStats.total_requests
      : null;
  const curateText = live?.curate_running
    ? en
      ? "Glossary curating"
      : "术语整理中"
    : en
      ? "Glossary idle"
      : "术语整理空闲";

  const todayMetric = formatTodayStatsMetric(todayStats, {
    en,
    curateText,
    formatNum: formatCount,
    unknownText: t(locale, "unknown"),
  });

  // 6 格实时指标（3×2）
  const metricItems = [
    {
      label:
        mode === "local"
          ? en
            ? "Local active / limit"
            : "本地槽位在飞 / 上限"
          : mode === "cloud"
            ? en
              ? "Primary active / limit"
              : "主路由在飞 / 上限"
            : en
              ? "Active / limit"
              : "当前路由在飞 / 上限",
      headerExtra:
        primaryLimit > 0 ? (
          <Meter
            value={primaryActive}
            max={primaryLimit}
            label={en ? "Primary route occupancy" : "主路由占用"}
          />
        ) : undefined,
      value:
        mode === "none" ? (
          t(locale, "unknown")
        ) : primaryLimit > 0 ? (
          <span class="ov-metric-inline">
            <span>{`${primaryActive} / ${primaryLimit}`}</span>
            <span class="ov-metric-unit" title={mode === "local" ? "local" : primaryLabel}>
              {mode === "local" ? "local" : primaryLabel}
            </span>
          </span>
        ) : (
          <span class="ov-metric-inline">
            <span>{formatCount(primaryActive, en)}</span>
            <span class="ov-metric-unit">{en ? "limit unknown" : "上限未知"}</span>
          </span>
        ),
      sub:
        mode === "none"
          ? en
            ? "Configure a route first"
            : "请先配置可用路由"
          : [
              `${en ? "Queue" : "排队"} ${formatCount(primaryWaiting, en)}`,
              inflightCoalescedText,
            ]
              .filter(Boolean)
              .join(" · "),
    },
    {
      label: en ? "Last 1m throughput" : "近 1 分钟吞吐",
      value: w1m ? (en ? `${formatCount(w1m.segments, en)} seg` : `${formatCount(w1m.segments, en)} 段`) : t(locale, "unknown"),
      sub: w1m
        ? en
          ? `${formatCount(w1m.chars, en)} chars · ${formatCount(w1m.requests, en)} req`
          : `${formatCount(w1m.chars, en)} 字符 · ${formatCount(w1m.requests, en)} 次请求`
        : en
          ? "Waiting for live stream"
          : "等待实时数据",
    },
    {
      label: en ? "Last 1m latency (p50)" : "近 1 分钟耗时 (p50)",
      value: formatLatencyValue(w1m ? w1m.p50_ms : null, en),
      sub: w1m
        ? en
          ? `OK ${formatCount(w1m.successes, en)} · Failed ${formatCount(w1m.failures, en)}`
          : `成功 ${formatCount(w1m.successes, en)} · 失败 ${formatCount(w1m.failures, en)}`
        : "–",
    },
    mode === "local"
      ? {
          label: en ? "Backend & instances" : "加速后端与实例",
          value: formatBackend(locale, st.backend || data.selected_backend),
          sub: en
            ? `Running ${activeDeployments}/${data.deployments.length} · ${data.settings.auto_start ? "Auto-start on" : "Manual start"}`
            : `运行实例 ${activeDeployments}/${data.deployments.length} · ${data.settings.auto_start ? "自动启动已开" : "按需手动启动"}`,
        }
      : {
          label: todayMetric.label,
          value: todayMetric.value,
          sub: todayMetric.sub,
        },
    {
      label: en ? "Cache hit rate" : "缓存命中率",
      value: formatCacheHitRate(cacheSource, en),
      sub:
        !cacheSource || cacheSource.lookups <= 0
          ? en
            ? "No lookups yet"
            : "暂无查询记录"
          : [
              en
                ? `Hits ${formatCount(cacheSource.hits, en)} / ${formatCount(cacheSource.lookups, en)}`
                : `命中 ${formatCount(cacheSource.hits, en)} / ${formatCount(cacheSource.lookups, en)}`,
              mode === "local"
                ? en
                  ? "includes local cache"
                  : "含本地缓存"
                : w1m
                  ? en
                    ? `1m hits ${formatCount(w1m.cache_hits, en)}`
                    : `近 1m 命中 ${formatCount(w1m.cache_hits, en)}`
                  : "",
            ]
              .filter(Boolean)
              .join(" · "),
    },
    {
      label: en ? "Last 1m fallbacks & errors" : "近 1 分钟回退与错误",
      value: !w1m ? (
        t(locale, "unknown")
      ) : (
        <span class="ov-metric-inline">
          <span class={w1m.fallbacks > 0 ? "ov-text-warn" : undefined}>
            {en ? `${formatCount(w1m.fallbacks, en)} fallback` : `${formatCount(w1m.fallbacks, en)} 回退`}
          </span>
          <span class="ov-metric-sep">·</span>
          <span class={w1m.failures > 0 ? "ov-text-error" : undefined}>
            {en ? `${formatCount(w1m.failures, en)} failed` : `${formatCount(w1m.failures, en)} 失败`}
          </span>
        </span>
      ),
      sub:
        errorRouteCount > 0 || warnRouteCount > 0
          ? [
              warnRouteCount > 0
                ? en
                  ? `${warnRouteCount} recovering`
                  : `${warnRouteCount} 冷却恢复中`
                : "",
              errorRouteCount > 0
                ? en
                  ? `${errorRouteCount} need action`
                  : `${errorRouteCount} 需处理`
                : "",
            ]
              .filter(Boolean)
              .join(" · ")
          : mode === "local" && todayStats
            ? todayStats.total_segments === 0 && todayRequests !== null && todayRequests > 0
              ? en
                ? `Today ${formatCount(todayRequests, en)} req (non-segment) · All routes healthy`
                : `今日 ${formatCount(todayRequests, en)} 次请求（仅非翻译段落） · 全部路由正常`
              : en
                ? `Today ${formatCount(todayStats.total_segments, en)} seg · All routes healthy`
                : `今日 ${formatCount(todayStats.total_segments, en)} 段 · 全部路由正常`
            : en
              ? "All routes healthy"
              : "全部路由正常",
    },
  ];

  // 路由实时表列定义（按主人要求不展示成功连击计数）
  const routeColumns: Column<OverviewRouteItem>[] = [
    {
      key: "order",
      header: "#",
      width: "40px",
      render: (r) => (
        <span
          class={r.isPrimary ? "ov-order primary" : !r.participating ? "ov-order off" : "ov-order"}
          aria-hidden={!r.participating ? "true" : undefined}
        >
          {r.orderLabel}
        </span>
      ),
    },
    {
      key: "route",
      header: en ? "Route / Model" : "路由 / 模型",
      render: (r) => (
        <span class="ov-route-name-cell">
          <span class={r.participating ? "ov-route-name" : "ov-route-name ui-muted"} title={r.name}>
            {r.name}
          </span>
          {r.model ? (
            <span class="ui-muted stats-model-sub ov-model-ellipsis" title={r.model}>
              {r.model}
            </span>
          ) : null}
          {r.isPrimary ? <Tag tone="accent">{en ? "Primary" : "主"}</Tag> : null}
        </span>
      ),
    },
    {
      key: "status",
      header: en ? "Status" : "状态",
      width: "120px",
      render: (r) => (
        <StatusDot tone={r.tone} title={r.tooltip}>
          {r.text}
        </StatusDot>
      ),
    },
    {
      key: "inflight",
      header: en ? "Active / Limit" : "在飞 / 上限",
      align: "end",
      width: "136px",
      render: (r) =>
        !r.participating ? (
          <span class="ui-muted">–</span>
        ) : r.limit > 0 ? (
          <span class="ov-inflight-cell">
            <span class="ov-inflight-bar">
              <Meter
                value={r.active}
                max={r.limit}
                label={en ? `${r.name} occupancy` : `${r.name} 占用`}
              />
            </span>
            <span class="ui-num">{`${r.active} / ${r.limit}`}</span>
          </span>
        ) : (
          <span class="ui-num ui-muted">{r.active > 0 ? formatCount(r.active, en) : "–"}</span>
        ),
    },
    {
      key: "waiting",
      header: en ? "Queue" : "排队",
      align: "end",
      width: "56px",
      render: (r) =>
        !r.participating ? (
          <span class="ui-muted">–</span>
        ) : (
          <span class={r.waiting > 0 ? "ui-num ov-text-warn" : "ui-num"}>
            {formatCount(r.waiting, en)}
          </span>
        ),
    },
    {
      key: "detail",
      header: en ? "Activity & cooldown" : "运行与冷却",
      align: "end",
      width: "200px",
      render: (r) => {
        const repairTarget = formatRouteRepairTarget(r.id, ready);
        return (
          <span class="ov-route-detail">
            {r.detail ? (
              <span
                class={
                  r.issueLevel === "error"
                    ? "ov-route-detail-text ov-text-error"
                    : r.issueLevel === "warn"
                      ? "ov-route-detail-text ov-text-warn"
                      : "ov-route-detail-text ui-muted"
                }
                title={r.tooltip || r.detail}
              >
                {r.detail}
              </span>
            ) : (
              <span class="ui-muted">–</span>
            )}
            {r.issueLevel === "error" ? (
              <Button
                size="sm"
                variant="ghost"
                class="ov-fix-btn"
                onClick={() => onNavigate(repairTarget.route, repairTarget.subPath)}
              >
                {en ? "Fix" : "修复"}
              </Button>
            ) : null}
          </span>
        );
      },
    },
  ];

  // 最近活动列定义（仅元数据，不含原文与译文）
  const recentColumns: Column<LiveRecentSegment>[] = [
    {
      key: "time",
      header: en ? "Time" : "时间",
      width: "84px",
      render: (seg) => <span class="ui-mono ui-muted">{formatLiveActivityTime(seg.ts)}</span>,
    },
    {
      key: "client",
      header: en ? "Client" : "客户端",
      render: (seg) => <span class="ov-recent-client">{formatRecentClientLabel(seg, en)}</span>,
    },
    {
      key: "source",
      header: en ? "Source" : "来源",
      width: "108px",
      render: (seg) => {
        const src = formatSourceKindLabel(seg.source_kind, en);
        return (
          <span class="ov-src-tag" data-tone={src.tone}>
            {src.label}
          </span>
        );
      },
    },
    {
      key: "route",
      header: en ? "Route · Model" : "渠道 · 模型",
      render: (seg) => {
        const label =
          seg.route_id === LOCAL_ROUTE_ID
            ? en
              ? "Local model"
              : "本地模型"
            : seg.route_id === "cache"
              ? en
                ? "Cache"
                : "缓存"
              : seg.route_id === "term"
                ? en
                  ? "Kept original"
                  : "保留原文"
                : channels.find((c) => c.id === seg.route_id)?.label || seg.route_id || "–";
        return (
          <span class="ov-route-name-cell">
            <span class="ov-route-name" title={label}>{label}</span>
            {seg.model ? (
              <span class="ui-muted stats-model-sub ov-model-ellipsis" title={seg.model}>
                {seg.model}
              </span>
            ) : null}
          </span>
        );
      },
    },
    {
      key: "duration",
      header: en ? "Duration" : "耗时",
      align: "end",
      width: "84px",
      render: (seg) => (
        <span class="ui-num ui-muted">
          {seg.duration_ms > 0 ? formatLatencyValue(seg.duration_ms, en) : "–"}
        </span>
      ),
    },
    {
      key: "result",
      header: en ? "Result" : "结果",
      align: "end",
      width: "110px",
      render: (seg) => {
        if (seg.error) {
          const msg = resolveError(seg.error, uiLang).message;
          const short = compactReason(msg);
          return (
            <span
              class={`${classifyChannelErrorTone(seg.error) === "warn" ? "ov-text-warn" : "ov-text-error"} ov-recent-err`}
              title={msg}
            >
              {short || (en ? "Failed" : "失败")}
            </span>
          );
        }
        if (seg.fallback) {
          return <span class="ov-result-fallback">{en ? "Fallback" : "已回退"}</span>;
        }
        if (seg.source_kind === "cache" || seg.source_kind === "cache-template" || seg.source_kind === "term" || seg.source_kind === "verbatim") {
          return <span class="ui-muted">{en ? "Hit" : "命中"}</span>;
        }
        return <span class="ov-text-ok">{en ? "OK" : "成功"}</span>;
      },
    },
  ];

  const recentFallbackCount = recentSegments.filter((s) => s.fallback).length;
  const latestSeg = recentSegments[0];

  const grants = data.extension?.grants || [];
  const online = grants.filter((g) => g.online);

  const renderLocalErrorBanner = () =>
    st.error && ready ? (
      <div class="feedback-banner" data-tone="error" role="alert">
        <div class="feedback-banner-row">
          <div class="feedback-banner-content">
            <strong>{resolveError(st.error, uiLang).message}</strong>
            {st.cooldown_until ? (
              <span>
                {" "}
                {en
                  ? `Retrying in ${countdown(st.cooldown_until, now) || "0s"} (${new Date(st.cooldown_until).toLocaleTimeString()}).`
                  : `将在 ${countdown(st.cooldown_until, now) || "0s"} 后自动重试（${new Date(st.cooldown_until).toLocaleTimeString()}）。`}
              </span>
            ) : null}
            {(isFailed || isCooldown) && data.selected_backend !== "cpu" ? (
              <>
                {" "}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={fallbackRunning}
                  busy={store.isBusy("overview:fallback-cpu")}
                  onClick={() => void handleRuntimeAction("fallback-cpu")}
                >
                  {fallbackRunning
                    ? en
                      ? "Switching to CPU…"
                      : "正在切换至 CPU…"
                    : en
                      ? "Use CPU instead"
                      : "改用 CPU"}
                </Button>
              </>
            ) : null}
          </div>
        </div>
        {st.detail || st.last_failure?.log_tail ? (
          <details class="feedback-details">
            <summary>
              <span>{en ? "Engine log" : "引擎日志"}</span>
              <IconChevronRight size={14} class="ds-chevron" />
            </summary>
            <div class="ds-disclosure-body">
              <pre>{st.last_failure?.log_tail || st.detail}</pre>
            </div>
          </details>
        ) : null}
      </div>
    ) : null;

  const renderLocalOpsRows = () => (
    <>
      {!ready ? (
        <SettingRow
          title={en ? "Local runtime & model" : "本地运行时与模型"}
          description={
            en
              ? "Not installed yet. Install them to run translations offline or as backup."
              : "尚未安装。安装后可离线推理，或作为云端故障时的备用。"
          }
        >
          <Button size="sm" variant="secondary" onClick={() => onNavigate("local-models", "models")}>
            {en ? "Go to Models & Runtime" : "去下载"}
          </Button>
        </SettingRow>
      ) : (
        <SettingRow
          title={en ? "Self-check & WebUI" : "自检与推理页面"}
          description={
            testSample
              ? en
                ? `${testSample.latencyMs} ms · "${testSample.output}"`
                : `${testSample.latencyMs} ms ·「${testSample.output}」`
              : en
                ? "Translate one sentence locally to confirm readiness, or open the local WebUI."
                : "用本地模型翻译一句话确认可用，或直接打开本地 WebUI。"
          }
        >
          <span class="ov-row-actions">
            {mode !== "local" ? (
              <>
                {isRunning ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<IconRefresh size={14} />}
                    busy={store.isBusy("overview:restart")}
                    onClick={() => void handleRuntimeAction("restart")}
                  >
                    {en ? "Restart" : "重启"}
                  </Button>
                ) : null}
                {isRunning || isTransitioning ? (
                  <Button
                    size="sm"
                    variant="danger"
                    icon={<IconSquare size={14} />}
                    busy={store.isBusy("overview:stop")}
                    onClick={() => void handleRuntimeAction("stop")}
                  >
                    {isTransitioning ? (en ? "Cancel" : "取消启动") : en ? "Stop" : "停止"}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<IconPlay size={14} />}
                    busy={store.isBusy("overview:start")}
                    onClick={() => void handleRuntimeAction("start")}
                  >
                    {isCooldown ? (en ? "Retry now" : "立即重试") : en ? "Start" : "启动"}
                  </Button>
                )}
              </>
            ) : null}
            {isRunning ? (
              <Button
                size="sm"
                variant="ghost"
                icon={<IconExternalLink size={14} />}
                onClick={() => void openWebUI()}
              >
                WebUI
              </Button>
            ) : null}
            <Button size="sm" busy={store.isBusy("overview:test")} onClick={handleQuickTest}>
              {en ? "Run self-check" : "运行自检"}
            </Button>
          </span>
        </SettingRow>
      )}
      {mode === "local" ? (
        <SettingRow
          title={en ? "Cache usage" : "缓存占用"}
          description={
            ts
              ? en
                ? `${formatCount(ts.model_entries, en)} entries · ${formatBytes(ts.model_cache_bytes, uiLang)}`
                : `${formatCount(ts.model_entries, en)} 条 · ${formatBytes(ts.model_cache_bytes, uiLang)}`
              : t(locale, "unknown")
          }
        >
          <Button size="sm" variant="ghost" onClick={() => onNavigate("cache")}>
            {en ? "Manage cache" : "缓存管理"}
          </Button>
        </SettingRow>
      ) : null}
    </>
  );

  return (
    <section class="panel mg-section ov-page">
      {data.recovered_from_backup ? (
        <div class="feedback-banner" data-tone="warning" role="status">
          {en
            ? "Settings were damaged and have been restored from the automatic backup."
            : "设置文件损坏，已自动从备份恢复。"}
        </div>
      ) : null}
      {data.evicted_deployments && data.evicted_deployments.length > 0 ? (
        <div class="feedback-banner" data-tone="info" role="status">
          {en
            ? `Idle deployments were stopped to free memory: ${data.evicted_deployments.join(", ")}`
            : `为腾出内存，已停止空闲实例：${data.evicted_deployments.join("、")}`}
        </div>
      ) : null}

      <PageHeader
        title={t(locale, "navOverview")}
        meta={
          <>
            <StatusDot tone={headerTone}>{headerStatusText}</StatusDot>
            {mode === "cloud" && data.primary_route?.min_cache_tier === "cloud" ? (
              <Tag tone="accent">{en ? "Skips older local cache" : "跳过本地旧缓存"}</Tag>
            ) : null}
            {mode === "local" && backendCode ? <Tag>{backendCode}</Tag> : null}
            {mode === "local" && st.degraded_cpu ? (
              <StatusDot tone="warn">{en ? "Running on CPU" : "已回退到 CPU"}</StatusDot>
            ) : null}
            <StatusDot tone={syncLabel.tone}>{syncLabel.text}</StatusDot>
          </>
        }
        description={headerDescription}
        actions={
          mode === "none" ? (
            <Button size="sm" variant="primary" onClick={() => onNavigate("channels")}>
              {en ? "Configure routes" : "去配置路由"}
            </Button>
          ) : mode === "cloud" ? (
            <Button
              size="sm"
              variant="primary"
              icon={<IconTranslate size={14} />}
              onClick={() => onNavigate("translate")}
            >
              {en ? "Translate" : "翻译工作台"}
            </Button>
          ) : !ready ? (
            <Button size="sm" variant="primary" onClick={() => onNavigate("local-models", "models")}>
              {en ? "Go to Models & Runtime" : "去模型与运行时下载"}
            </Button>
          ) : (
            <>
              {isRunning ? (
                <Button
                  size="sm"
                  icon={<IconRefresh size={14} />}
                  busy={store.isBusy("overview:restart")}
                  onClick={() => void handleRuntimeAction("restart")}
                >
                  {en ? "Restart" : "重启"}
                </Button>
              ) : null}
              {isRunning || isTransitioning ? (
                <Button
                  size="sm"
                  variant="danger"
                  icon={<IconSquare size={14} />}
                  busy={store.isBusy("overview:stop")}
                  onClick={() => void handleRuntimeAction("stop")}
                >
                  {isTransitioning ? (en ? "Cancel" : "取消启动") : en ? "Stop" : "停止"}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<IconPlay size={14} />}
                  busy={store.isBusy("overview:start")}
                  onClick={() => void handleRuntimeAction("start")}
                >
                  {isCooldown ? (en ? "Retry now" : "立即重试") : en ? "Start" : "启动"}
                </Button>
              )}
              <Button
                size="sm"
                variant="primary"
                icon={<IconTranslate size={14} />}
                onClick={() => onNavigate("translate")}
              >
                {en ? "Translate" : "翻译工作台"}
              </Button>
            </>
          )
        }
      />

      <FeedbackBanner scope="overview" lang={uiLang} />

      {fallbackOp && fallbackOp.state !== "success" ? (
        <OperationProgress
          op={fallbackOp}
          kindLabel={formatOperationKind("fallback_cpu", uiLang)}
          lang={uiLang}
          busyCancel={store.isBusy(`op:cancel:${fallbackOp.id}`)}
          busyRetry={store.isBusy("overview:fallback-cpu")}
          onCancel={
            fallbackOp.state === "running"
              ? () => void handleCancelOp(fallbackOp)
              : undefined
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

      {mode !== "cloud" ? renderLocalErrorBanner() : null}

      <div class="overview-metrics">
        <MetricGrid items={metricItems} />
      </div>

      <Section
        title={en ? "Route live status" : "路由实时状态"}
        description={
          mode === "local"
            ? en
              ? "Local inference runs first; cloud channels stand by as fallback."
              : "优先使用本地推理；云端渠道作为备用顺位。"
            : mode === "none"
              ? en
                ? "Add and enable at least one route to start translating."
                : "请先添加并启用至少一条路由。"
              : en
                ? "Tried in order; local model stays idle while the first route works. Red needs action, yellow self-recovers."
                : "按顺序尝试；第 1 顺位可用时不会唤醒本地模型。红色需手动处理，黄色会自己恢复。"
        }
        actions={
          <Button size="sm" variant="ghost" onClick={() => onNavigate("channels")}>
            {en ? "Manage routes" : "管理路由"}
            <IconChevronRight size={14} />
          </Button>
        }
        flush
      >
        <DataTable
          columns={routeColumns}
          rows={displayedRoutes}
          rowKey={(r) => r.id}
          label={en ? "Route live status" : "路由实时状态"}
          maxHeight="360px"
          fixedLayout
          rowClassName={(r) =>
            !r.participating
              ? "ov-route-row-disabled"
              : r.issueLevel === "error"
                ? "ov-route-row-error"
                : r.issueLevel === "warn"
                  ? "ov-route-row-warn"
                  : undefined
          }
        />
        {allRoutes.length <= 1 ? (
          <div class="rt-foot">
            <span class="rt-foot-desc">
              {mode === "local"
                ? en
                  ? "Only the local model is configured. Add a cloud channel as backup while it starts."
                  : "目前只有本地模型。可以加一个云端渠道，在本地模型启动时顶上。"
                : en
                  ? "Only one route is configured. Add another channel for fallback."
                  : "目前只有一条路由，可再添加一个渠道或安装本地模型作为备用。"}
            </span>
            <Button size="sm" onClick={() => onNavigate("channels")}>
              {en ? "Add channel" : "添加渠道"}
            </Button>
          </div>
        ) : routeSelection.hiddenCount > 0 ? (
          <div class="rt-foot">
            <span class="rt-foot-desc">
              {showAllRoutes
                ? en
                  ? `Showing all ${allRoutes.length} routes`
                  : `已展开全部 ${allRoutes.length} 条路由`
                : en
                  ? `${routeSelection.hiddenCount} more normal route(s) hidden`
                  : `还有 ${routeSelection.hiddenCount} 条正常路由`}
            </span>
            <Button size="sm" variant="ghost" onClick={() => setShowAllRoutes((v) => !v)}>
              {showAllRoutes ? (en ? "Collapse" : "收起") : en ? "Show all" : "展开全部"}
            </Button>
          </div>
        ) : null}
      </Section>

      {mode === "local" ? (
        <SettingGroup title={en ? "Local model" : "本地模型"}>{renderLocalOpsRows()}</SettingGroup>
      ) : null}

      <Section
        title={
          <span class="ov-section-title-row">
            <span>{en ? "Recent activity" : "最近活动"}</span>
            <Tag tone="muted">
              {en ? "Last 30 · no source or translation text" : "最近 30 段 · 不记原文和译文"}
            </Tag>
          </span>
        }
        description={
          recentCollapsed
            ? undefined
            : en
              ? "Newest first, limited to ~6 visible rows. Collapse to save space."
              : "按到达倒序，限高展示最近请求；可收起以减少页面占用。"
        }
        actions={
          <Button size="sm" variant="ghost" onClick={toggleRecentCollapsed}>
            {recentCollapsed ? (en ? "Expand" : "展开") : en ? "Collapse" : "收起"}
          </Button>
        }
        flush
      >
        {recentCollapsed ? (
          <button
            type="button"
            class="ov-recent-summary"
            onClick={toggleRecentCollapsed}
            aria-expanded="false"
          >
            <span class="ov-recent-summary-left">
              <IconChevronRight size={14} class="ov-chevron" />
              <span>
                {recentSegments.length === 0
                  ? en
                    ? "No recent segments yet"
                    : "暂无最近活动记录"
                  : en
                    ? `${recentFallbackCount} fallback(s) · Latest ${relativeTime(latestSeg?.ts, en, now)}`
                    : `${recentFallbackCount} 次回退 · 最新 ${relativeTime(latestSeg?.ts, en, now)}`}
              </span>
            </span>
            <span class="ui-muted">{en ? "Click to expand" : "点击展开"}</span>
          </button>
        ) : recentSegments.length === 0 ? (
          <EmptyState
            compact
            title={en ? "No recent segments yet" : "还没有最近的翻译活动"}
          />
        ) : (
          <>
            <div class="ov-recent-scroll">
              <DataTable
                columns={recentColumns}
                rows={recentSegments}
                rowKey={(seg, i) => `${seg.ts}:${seg.route_id}:${i}`}
                label={en ? "Recent translation activity" : "最近翻译活动"}
              />
            </div>
            <div class="ov-recent-foot">
              <span class="ui-muted">
                {en
                  ? `Showing the latest ${recentSegments.length} of up to 30 segments`
                  : `显示最近 ${recentSegments.length} 段（最多保留 30 段）`}
              </span>
              {inflightCoalescedText ? (
                <span class="ui-muted">{inflightCoalescedText}</span>
              ) : null}
            </div>
          </>
        )}
      </Section>

      <StatsCard
        active={active}
        locale={locale}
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
                : `${en ? "Last seen" : "最近在线"}：${relativeTime(
                    grants
                      .map((g) => g.last_used_at)
                      .filter(Boolean)
                      .sort()
                      .pop(),
                    en,
                  )}`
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

      {mode !== "local" ? (
        <details class="ds-disclosure ov-local-disclosure">
          <summary>
            <span class="ov-local-summary">
              <IconChevronRight size={14} class="ds-chevron" />
              <strong>{en ? "Local model & runtime (standby)" : "本地模型与运行时（备用）"}</strong>
              <span class="ui-muted">
                {ready
                  ? `· ${data.settings.model || (en ? "Ready" : "已就绪")} · ${stateText}`
                  : en
                    ? "· Not installed"
                    : "· 未安装"}
              </span>
              {st.error && ready ? (
                <StatusDot tone="error">{en ? "Error" : "异常"}</StatusDot>
              ) : null}
            </span>
            <span class="ui-muted">{en ? "Show controls" : "展开运维操作"}</span>
          </summary>
          <div class="ds-disclosure-body ov-local-body">
            {renderLocalErrorBanner()}
            <div class="ov-local-rows">{renderLocalOpsRows()}</div>
          </div>
        </details>
      ) : null}

      <footer class="ov-cache-foot">
        <span class="ui-muted">
          {ts
            ? en
              ? `Cache total: ${formatCount(ts.cloud_cache_entries, en)} (cloud) / ${formatCount(ts.model_entries, en)} (incl. local) · ${formatBytes(ts.model_cache_bytes, uiLang)}`
              : `缓存总量：${formatCount(ts.cloud_cache_entries, en)} 条（云端） / ${formatCount(ts.model_entries, en)} 条（含本地） · ${formatBytes(ts.model_cache_bytes, uiLang)}`
            : en
              ? "Cache total: unknown"
              : "缓存总量：未知"}
        </span>
        <Button size="sm" variant="ghost" onClick={() => onNavigate("cache")}>
          {en ? "Manage cache" : "缓存管理"}
        </Button>
      </footer>
    </section>
  );
}
