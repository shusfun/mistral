import { useEffect, useState } from "preact/hooks";
import { IconChevronRight, SegmentedControl } from "@shared/design-system";
import { api } from "../api";
import { toUiLang, type ManagerLocale } from "../i18n";
import { formatCount } from "../llm-api";
import {
  formatStatsClientName,
  formatStatsDuration,
  formatStatsEmptyMessage,
  formatStatsErrorLabel,
  formatStatsRate,
  formatStatsRouteName,
  sortClientStats,
  summarizeStatsWindow,
} from "../stats-view";
import type { ClientStatsView, RouteStatsView, StatsResponse, StatsWindow } from "../types";
import { DataTable, EmptyState, Section, Skeleton, Tag, type Column } from "../ui/primitives";

export function StatsCard({
  locale,
  active = true,
  refreshKey,
}: {
  locale: ManagerLocale;
  active?: boolean;
  refreshKey?: string;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const [windowKey, setWindowKey] = useState<StatsWindow>("today");
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorText, setErrorText] = useState("");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    const ctrl = new AbortController();
    let mounted = true;
    setLoading(true);
    setErrorText("");
    api<StatsResponse>(`/api/v1/stats?window=${encodeURIComponent(windowKey)}`, undefined, {
      signal: ctrl.signal,
    })
      .then((res) => {
        if (!mounted) return;
        setStats(res);
        setLoading(false);
      })
      .catch((err) => {
        if (!mounted || err?.code === "cancelled" || err?.message === "cancelled") return;
        setErrorText(formatStatsErrorLabel(err?.message || "request_failed", uiLang));
        setLoading(false);
      });
    return () => {
      mounted = false;
      ctrl.abort();
    };
  }, [active, windowKey, refreshKey, uiLang]);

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
          <span class="stats-route-name">{formatStatsRouteName(rt.route_id, rt.route_label, en)}</span>
          {rt.model ? <span class="ui-muted stats-model-sub">{rt.model}</span> : null}
        </span>
      ),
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
        rt.route_id === "cache" || rt.route_id === "term" || rt.route_id === "verbatim"
          ? "–"
          : formatStatsRate(rt.success_rate, en),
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
      render: (c) => (
        <span class={c.failure_count > 0 ? "stats-rate-warn" : undefined}>
          {formatStatsRate(c.success_rate, en)}
        </span>
      ),
    },
    {
      key: "latency",
      header: en ? "Avg latency (p50)" : "平均耗时 (p50)",
      align: "end",
      render: (c) => (
        <span
          title={
            c.p50_ms > 0
              ? en
                ? `p50 ${formatStatsDuration(c.p50_ms)} · p95 ${formatStatsDuration(c.p95_ms)}`
                : `p50 ${formatStatsDuration(c.p50_ms)} · p95 ${formatStatsDuration(c.p95_ms)}`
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
      render: (c) => (
        <span class="stats-route-cell">
          <span class="stats-route-name">
            {formatStatsRouteName(c.primary_route_id, c.primary_route_label, en)}
          </span>
          {c.primary_model ? <span class="ui-muted stats-model-sub">{c.primary_model}</span> : null}
        </span>
      ),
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
              {en ? "Term kept" : "术语原样"}：{formatCount(c.term_kept, en)}
            </span>
          ) : null}
        </div>
        <DataTable
          columns={routeColumns}
          rows={c.routes}
          rowKey={(rt) => `${rt.route_id}:${rt.model}`}
          label={en ? "Route breakdown" : "渠道明细"}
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

  return (
    <Section
      title={en ? "Translation stats" : "翻译统计"}
      description={
        summary.hasData
          ? en
            ? `${formatCount(summary.totalSegments, en)} segments · ${formatCount(summary.totalChars, en)} chars${
                summary.totalFallbacks > 0 ? ` · ${formatCount(summary.totalFallbacks, en)} fallbacks` : ""
              }`
            : `共 ${formatCount(summary.totalSegments, en)} 段 · ${formatCount(summary.totalChars, en)} 字符${
                summary.totalFallbacks > 0 ? ` · 回退 ${formatCount(summary.totalFallbacks, en)} 次` : ""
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
          onChange={(next) => {
            setWindowKey(next);
            setExpandedKey(null);
          }}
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
        <EmptyState compact title={formatStatsEmptyMessage(windowKey, en)} />
      ) : (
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
      )}
    </Section>
  );
}
