import { useEffect, useRef, useState } from "preact/hooks";
import { IconChevronRight, SegmentedControl } from "@shared/design-system";
import { api } from "../api";
import { toUiLang, type ManagerLocale } from "../i18n";
import { useLiveSnapshot } from "../live-context";
import { createStatsRefreshController, type StatsRefreshController } from "../live-data";
import { formatCount } from "../llm-api";
import {
  formatStatsClientName,
  formatStatsDuration,
  formatStatsEmptyMessage,
  formatStatsErrorLabel,
  formatStatsRate,
  formatStatsRouteName,
  isNonSegmentRequestRow,
  pickPrimaryRoute,
  sortClientStats,
  sortRouteStats,
  summarizeStatsWindow,
} from "../stats-view";
import { formatLiveSyncLabel } from "../overview-view";
import type { ClientStatsView, RouteStatsView, StatsResponse, StatsWindow } from "../types";
import { DataTable, type Column } from "../ui/data-table";
import { EmptyState, Section, Skeleton, StatusDot, Tag } from "../ui/primitives";

export function StatsCard({
  locale,
  active = true,
  statsVersion,
  sseConnected,
  onTodayStats,
  onWindowChange,
}: {
  locale: ManagerLocale;
  active?: boolean;
  statsVersion?: number;
  sseConnected?: boolean;
  onTodayStats?: (stats: StatsResponse | null) => void;
  onWindowChange?: (windowKey: StatsWindow) => void;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const live = useLiveSnapshot();
  const effectiveVersion = statsVersion ?? live?.stats_version;
  const [windowKey, setWindowKey] = useState<StatsWindow>("today");
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorText, setErrorText] = useState("");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [pageVisible, setPageVisible] = useState(
    () => typeof document === "undefined" || !document.hidden,
  );
  const isVisible = active && pageVisible;

  const mountedRef = useRef(true);
  const windowRef = useRef<StatsWindow>(windowKey);
  const uiLangRef = useRef(uiLang);
  const onTodayStatsRef = useRef(onTodayStats);
  const onWindowChangeRef = useRef(onWindowChange);
  const fetchCtrlRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);
  const refreshCtrlRef = useRef<StatsRefreshController | null>(null);
  const initialMountRef = useRef(true);
  const initialDoneRef = useRef(false);

  windowRef.current = windowKey;
  uiLangRef.current = uiLang;
  onTodayStatsRef.current = onTodayStats;
  onWindowChangeRef.current = onWindowChange;

  const runFetch = (showLoading: boolean, silent: boolean) => {
    fetchCtrlRef.current?.abort();
    const ctrl = new AbortController();
    fetchCtrlRef.current = ctrl;
    const seq = ++reqSeqRef.current;
    const targetWindow = windowRef.current;
    if (showLoading) {
      setLoading(true);
      setErrorText("");
    }
    api<StatsResponse>(`/api/v1/stats?window=${encodeURIComponent(targetWindow)}`, undefined, {
      signal: ctrl.signal,
      silent,
    })
      .then((res) => {
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        setStats(res);
        if (targetWindow === "today") {
          onTodayStatsRef.current?.(res);
        }
        if (!initialDoneRef.current) {
          initialDoneRef.current = true;
          refreshCtrlRef.current?.onInitialFetchComplete();
        }
        setErrorText("");
        setLoading(false);
      })
      .catch((err) => {
        if (
          !mountedRef.current ||
          seq !== reqSeqRef.current ||
          err?.code === "cancelled" ||
          err?.message === "cancelled"
        ) {
          return;
        }
        if (showLoading) {
          setErrorText(formatStatsErrorLabel(err?.message || "request_failed", uiLangRef.current));
          setLoading(false);
        }
      });
  };

  useEffect(() => {
    mountedRef.current = true;
    const onVisibility = () => {
      setPageVisible(!document.hidden);
    };
    document.addEventListener("visibilitychange", onVisibility);

    const controller = createStatsRefreshController({
      onFetch: (reason, showLoading) => {
        runFetch(showLoading, reason === "live");
      },
    });
    refreshCtrlRef.current = controller;

    // 首次挂载静默拉取当前时间窗
    if (active && (typeof document === "undefined" || !document.hidden)) {
      initialMountRef.current = false;
      runFetch(true, true);
    }

    return () => {
      mountedRef.current = false;
      document.removeEventListener("visibilitychange", onVisibility);
      fetchCtrlRef.current?.abort();
      controller.dispose();
      refreshCtrlRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!isVisible) {
      refreshCtrlRef.current?.onActive(false);
      return;
    }
    if (initialMountRef.current) {
      initialMountRef.current = false;
      runFetch(true, true);
      return;
    }
    refreshCtrlRef.current?.onActive(true);
  }, [isVisible]);

  useEffect(() => {
    refreshCtrlRef.current?.onVersion(effectiveVersion, isVisible);
  }, [effectiveVersion, isVisible]);

  const handleWindowChange = (next: StatsWindow) => {
    if (next === windowKey) return;
    windowRef.current = next;
    setWindowKey(next);
    setExpandedKey(null);
    onWindowChangeRef.current?.(next);
    // 用户切换时间窗：取消挂起的实时刷新，进入加载态并正常上报请求事件
    if (refreshCtrlRef.current) {
      refreshCtrlRef.current.onWindowChange();
    } else {
      runFetch(true, false);
    }
  };

  const toggleExpand = (key: string) => {
    setExpandedKey((prev) => (prev === key ? null : key));
  };

  const summary = summarizeStatsWindow(stats);
  const clients = stats ? sortClientStats(stats.clients) : [];

  const routeColumns: Column<RouteStatsView>[] = [
    {
      key: "route",
      header: en ? "Channel / Route" : "渠道 / 路由",
      render: (rt) => (
        <span class="stats-route-cell">
          <span class="stats-route-name" title={formatStatsRouteName(rt.route_id, rt.route_label, en)}>
            {formatStatsRouteName(rt.route_id, rt.route_label, en)}
          </span>
          {rt.model ? (
            <span class="ui-muted stats-model-sub" title={rt.model}>
              {rt.model}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      key: "requests",
      header: en ? "Requests" : "请求数",
      align: "end",
      render: (rt) => (typeof rt.request_count === "number" ? formatCount(rt.request_count, en) : "–"),
    },
    {
      key: "segments",
      header: en ? "Segments" : "段数",
      align: "end",
      render: (rt) => formatCount(rt.total_segments, en),
    },
    {
      key: "rate",
      header: en ? "Success" : "成功率",
      align: "end",
      render: (rt) =>
        isNonSegmentRequestRow(rt) ? (
          <span title={en ? "Non-translation request (no segments)" : "非翻译段落请求"}>–</span>
        ) : rt.route_id === "cache" || rt.route_id === "term" || rt.route_id === "verbatim" ? (
          "–"
        ) : (
          formatStatsRate(rt.success_rate, en)
        ),
    },
    {
      key: "latency",
      header: en ? "p50 / p95" : "耗时 p50 / p95",
      align: "end",
      render: (rt) =>
        rt.p50_ms > 0 ? `${formatStatsDuration(rt.p50_ms)} / ${formatStatsDuration(rt.p95_ms)}` : "–",
    },
    {
      key: "fallback",
      header: en ? "Fallback" : "回退",
      align: "end",
      render: (rt) => (rt.fallback_count > 0 ? formatCount(rt.fallback_count, en) : "–"),
    },
  ];

  const clientColumns: Column<ClientStatsView>[] = [
    {
      key: "client",
      header: en ? "Client" : "客户端",
      render: (c) => {
        const isOpen = expandedKey === c.client_key;
        return (
          <button
            type="button"
            class="stats-client-toggle"
            aria-expanded={isOpen ? "true" : "false"}
            onClick={(e) => {
              e.stopPropagation();
              toggleExpand(c.client_key);
            }}
          >
            <IconChevronRight size={14} class={isOpen ? "stats-chevron open" : "stats-chevron"} />
            <span class="stats-client-name">{formatStatsClientName(c, en)}</span>
          </button>
        );
      },
    },
    {
      key: "requests",
      header: en ? "Requests" : "请求数",
      align: "end",
      render: (c) => (typeof c.request_count === "number" ? formatCount(c.request_count, en) : "–"),
    },
    {
      key: "segments",
      header: en ? "Segments" : "段数",
      align: "end",
      render: (c) => (
        <span class="stats-num-cell">
          <span>{formatCount(c.total_segments, en)}</span>
          {c.cache_hits > 0 ? (
            <span class="stats-sub-meta">
              {en ? `${formatCount(c.cache_hits, en)} cached` : `缓存 ${formatCount(c.cache_hits, en)}`}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      key: "success_rate",
      header: en ? "Success" : "成功率",
      align: "end",
      render: (c) =>
        isNonSegmentRequestRow(c) ? (
          <span title={en ? "Non-translation request (no segments)" : "非翻译段落请求"}>–</span>
        ) : (
          <span class={c.failure_count > 0 ? "stats-rate-warn" : undefined}>
            {formatStatsRate(c.success_rate, en)}
          </span>
        ),
    },
    {
      key: "latency",
      header: en ? "Latency (p50)" : "耗时 (p50)",
      align: "end",
      render: (c) => (
        <span
          title={
            c.p50_ms > 0
              ? `p50 ${formatStatsDuration(c.p50_ms)} · p95 ${formatStatsDuration(c.p95_ms)}`
              : undefined
          }
        >
          {formatStatsDuration(c.p50_ms)}
        </span>
      ),
    },
    {
      key: "primary_route",
      header: en ? "Primary channel" : "主要渠道",
      render: (c) => {
        const primary = pickPrimaryRoute(c.routes);
        const routeId = primary?.route_id || c.primary_route_id;
        const routeLabel = primary?.route_label || c.primary_route_label;
        const model = primary?.model || c.primary_model;
        return (
          <span class="stats-route-cell">
            <span class="stats-route-name" title={formatStatsRouteName(routeId, routeLabel, en)}>
              {formatStatsRouteName(routeId, routeLabel, en)}
            </span>
            {model ? (
              <span class="ui-muted stats-model-sub" title={model}>
                {model}
              </span>
            ) : null}
          </span>
        );
      },
    },
  ];

  const renderClientDetail = (c: ClientStatsView) => {
    const errEntries = Object.entries(c.errors || {}).sort((a, b) => b[1] - a[1]);
    return (
      <div class="stats-detail-panel">
        <div class="stats-detail-meta">
          <span>
            {en ? "Chars" : "字符数"}：{formatCount(c.chars, en)}
          </span>
          <span>
            {en ? "Cache hit rate" : "缓存命中率"}：{formatStatsRate(c.cache_hit_rate, en)}
          </span>
          <span>
            {en ? "Fallbacks" : "回退"}：{formatCount(c.fallback_count, en)}
          </span>
          {c.verbatim_count > 0 ? (
            <span>
              {en ? "Code kept" : "代码块原样"}：{formatCount(c.verbatim_count, en)}
            </span>
          ) : null}
          {c.term_kept > 0 ? (
            <span>
              {en ? "Kept original" : "保留原文"}：{formatCount(c.term_kept, en)}
            </span>
          ) : null}
          {typeof c.term_missed === "number" && c.term_missed > 0 ? (
            <span>
              {en ? "Term missed" : "术语未命中"}：{formatCount(c.term_missed, en)}
            </span>
          ) : null}
        </div>
        <DataTable
          columns={routeColumns}
          rows={sortRouteStats(c.routes)}
          rowKey={(rt) => `${rt.route_id}:${rt.model}`}
          label={en ? "Route breakdown" : "渠道明细"}
          maxHeight="280px"
        />
        {errEntries.length > 0 ? (
          <div class="stats-errors-block">
            <div class="stats-errors-title">{en ? "Failure reasons" : "失败原因"}</div>
            <ul class="stats-errors-list">
              {errEntries.map(([code, count]) => (
                <li key={code} class="stats-error-item">
                  <span class="stats-error-desc">{formatStatsErrorLabel(code, uiLang)}</span>
                  <Tag tone="muted">{code}</Tag>
                  <span class="stats-error-count">{formatCount(count, en)}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    );
  };

  const syncLabel = sseConnected !== undefined ? formatLiveSyncLabel(sseConnected, en) : null;

  return (
    <Section
      title={
        <span class="ov-section-title-row">
          <span>{en ? "Translation stats" : "翻译统计"}</span>
          {syncLabel ? <StatusDot tone={syncLabel.tone}>{syncLabel.text}</StatusDot> : null}
        </span>
      }
      description={
        summary.hasData
          ? summary.totalSegments <= 0 && (summary.totalRequests ?? 0) > 0
            ? en
              ? `Non-segment requests only · ${formatCount(summary.totalRequests ?? 0, en)} requests${
                  summary.totalChars > 0 ? ` · ${formatCount(summary.totalChars, en)} chars` : ""
                }`
              : `仅非翻译段落请求 · ${formatCount(summary.totalRequests ?? 0, en)} 次请求${
                  summary.totalChars > 0 ? ` · ${formatCount(summary.totalChars, en)} 字符` : ""
                }`
            : en
              ? `${formatCount(summary.totalSegments, en)} segments${
                  summary.totalRequests !== null ? ` · ${formatCount(summary.totalRequests, en)} requests` : ""
                } · ${formatCount(summary.totalChars, en)} chars${
                  summary.totalFallbacks > 0 ? ` · ${formatCount(summary.totalFallbacks, en)} fallbacks` : ""
                }${
                  summary.totalTermMissed > 0 ? ` · ${formatCount(summary.totalTermMissed, en)} term missed` : ""
                }`
              : `共 ${formatCount(summary.totalSegments, en)} 段${
                  summary.totalRequests !== null ? ` · ${formatCount(summary.totalRequests, en)} 次请求` : ""
                } · ${formatCount(summary.totalChars, en)} 字符${
                  summary.totalFallbacks > 0 ? ` · 回退 ${formatCount(summary.totalFallbacks, en)} 次` : ""
                }${
                  summary.totalTermMissed > 0 ? ` · 术语未命中 ${formatCount(summary.totalTermMissed, en)}` : ""
                }`
          : en
            ? "Grouped by client and channel. Kept for the last 48 hours."
            : "按客户端与渠道汇总，保留最近 48 小时。"
      }
      actions={
        <SegmentedControl<StatsWindow>
          value={windowKey}
          ariaLabel={en ? "Stats time window" : "统计时间范围"}
          options={[
            { value: "today", label: en ? "Today" : "今天" },
            { value: "1h", label: en ? "1h" : "最近 1 小时" },
            { value: "24h", label: en ? "24h" : "24 小时" },
          ]}
          onChange={handleWindowChange}
        />
      }
      flush
    >
      {loading && !stats ? (
        <div class="stats-pad">
          <Skeleton rows={2} height={44} label={en ? "Loading translation stats" : "正在加载翻译统计"} />
        </div>
      ) : errorText ? (
        <div class="stats-pad stats-error-msg" role="status">
          {errorText}
        </div>
      ) : !summary.hasData ? (
        <div class={loading ? "stats-refreshing" : undefined} aria-busy={loading ? "true" : undefined}>
          <EmptyState compact title={formatStatsEmptyMessage(windowKey, en)} />
        </div>
      ) : (
        <div class={loading ? "stats-refreshing" : undefined} aria-busy={loading ? "true" : undefined}>
          <DataTable
            columns={clientColumns}
            rows={clients}
            rowKey={(c) => c.client_key}
            label={en ? "Translation stats by client" : "按客户端的翻译统计"}
            isExpanded={(c) => expandedKey === c.client_key}
            renderExpanded={renderClientDetail}
            onRowClick={(c) => toggleExpand(c.client_key)}
            rowClassName={() => "stats-clickable-row"}
          />
        </div>
      )}
    </Section>
  );
}
