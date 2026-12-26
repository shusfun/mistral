import { useState } from "preact/hooks";
import { Button, IconChevronRight } from "@shared/design-system";
import { formatDuration, formatRelative, formatRelativeTitle } from "@shared/design-system/format";
import { classifyChannelErrorTone } from "../channels/channel-errors";
import type { ChannelView } from "../../llm-types";
import { formatMergedInflightText, formatRecentClientLabel } from "../../overview-view";
import type { LiveRecentSegment } from "../../types";
import { DataTable, type Column } from "../../ui/data-table";
import { EmptyState, Section } from "../../ui/primitives";
import { StatusText } from "../../ui/status-text";
import { clampRelativeNow, formatRecentError, formatRecentSource } from "./recent-model";

const DEFAULT_VISIBLE_ROWS = 5;

function compactReason(raw: string): string {
  return raw.split(/[，。,；;（(]|\.\s+|\.$/)[0].trim() || raw.trim();
}

export function RecentActivitySection({
  recentSegments,
  channels,
  inflightCoalesced,
  collapsed,
  now,
  uiLang,
  onToggleCollapsed,
}: {
  recentSegments: readonly LiveRecentSegment[];
  channels: readonly Pick<ChannelView, "id" | "label">[];
  inflightCoalesced?: number;
  collapsed: boolean;
  now: number;
  uiLang: "zh-CN" | "en";
  onToggleCollapsed: () => void;
}) {
  const en = uiLang === "en";
  const [showAll, setShowAll] = useState(false);

  const visibleRows = showAll ? recentSegments : recentSegments.slice(0, DEFAULT_VISIBLE_ROWS);
  const canExpandMore = recentSegments.length > DEFAULT_VISIBLE_ROWS;
  const inflightCoalescedText = formatMergedInflightText(inflightCoalesced, en);
  const fallbackCount = recentSegments.filter((s) => s.fallback && !s.error).length;
  const latestSeg = recentSegments[0];

  const columns: Column<LiveRecentSegment>[] = [
    {
      key: "time",
      header: en ? "Time" : "时间",
      width: "96px",
      render: (seg) => (
        <span class="ui-muted" title={formatRelativeTitle(seg.ts, uiLang)}>
          {formatRelative(seg.ts, uiLang, clampRelativeNow(now, seg.ts))}
        </span>
      ),
    },
    {
      key: "client",
      header: en ? "Client" : "客户端",
      width: "132px",
      render: (seg) => (
        <span class="ov-recent-client">{formatRecentClientLabel(seg, en)}</span>
      ),
    },
    {
      key: "source",
      header: en ? "Source" : "来源",
      render: (seg) => {
        const src = formatRecentSource(seg, channels, en);
        return (
          <span class="ov-recent-source">
            <span class="ov-route-name" title={src.title || src.label}>
              {src.label}
            </span>
            {src.model ? (
              <span class="ov-model-sub" title={src.model}>
                {src.model}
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
      width: "88px",
      priority: "secondary",
      render: (seg) => (
        <span class="ui-num ui-muted">
          {seg.duration_ms > 0 ? formatDuration(seg.duration_ms, uiLang) : "—"}
        </span>
      ),
    },
    {
      key: "result",
      header: en ? "Result" : "结果",
      align: "end",
      width: "140px",
      render: (seg) => {
        if (seg.error) {
          const msg = formatRecentError(seg.error, uiLang);
          const short = compactReason(msg);
          const tone = classifyChannelErrorTone(seg.error) === "warn" ? "attention" : "fault";
          return (
            <span class="ov-recent-err" title={msg}>
              <StatusText
                state={tone}
                dot={false}
                label={short || (en ? "Failed" : "失败")}
                lang={uiLang}
              />
            </span>
          );
        }
        if (seg.fallback) {
          return (
            <StatusText
              state="ok"
              dot={false}
              label={en ? "Served by backup" : "备用承接"}
              lang={uiLang}
            />
          );
        }
        if (
          seg.source_kind === "cache" ||
          seg.source_kind === "cache_fallback" ||
          seg.source_kind === "cache-fallback" ||
          seg.source_kind === "cache-template" ||
          seg.source_kind === "term" ||
          seg.source_kind === "verbatim"
        ) {
          return <span class="ui-muted">{en ? "Hit" : "命中"}</span>;
        }
        return <StatusText state="ok" dot={false} label={en ? "OK" : "成功"} lang={uiLang} />;
      },
    },
  ];

  const handleRightAction = () => {
    if (collapsed) {
      onToggleCollapsed();
      return;
    }
    if (canExpandMore) {
      setShowAll((prev) => !prev);
      return;
    }
    onToggleCollapsed();
  };

  const rightLabel = collapsed
    ? en
      ? "Expand"
      : "展开"
    : canExpandMore
      ? showAll
        ? en
          ? "Show 5"
          : "收起"
        : en
          ? "All"
          : "全部"
      : en
        ? "Collapse"
        : "收起";

  return (
    <Section
      title={en ? "Recent activity" : "最近活动"}
      actions={
        <Button size="sm" variant="ghost" onClick={handleRightAction}>
          {rightLabel}
          {!showAll && !collapsed && canExpandMore ? <IconChevronRight size={14} /> : null}
        </Button>
      }
      flush
    >
      {collapsed ? (
        <Button
          variant="ghost"
          class="ov-recent-summary"
          aria-expanded="false"
          onClick={onToggleCollapsed}
        >
          <span class="ov-recent-summary-left">
            <IconChevronRight size={14} class="ov-chevron" />
            <span>
              {recentSegments.length === 0
                ? en
                  ? "No recent segments yet"
                  : "暂无最近活动记录"
                : en
                  ? `${fallbackCount} served by backup · Latest ${formatRelative(latestSeg?.ts, uiLang, clampRelativeNow(now, latestSeg?.ts))}`
                  : `${fallbackCount} 段由备用渠道承接 · 最新 ${formatRelative(latestSeg?.ts, uiLang, clampRelativeNow(now, latestSeg?.ts))}`}
            </span>
          </span>
          <span class="ui-muted">{en ? "Expand" : "展开"}</span>
        </Button>
      ) : recentSegments.length === 0 ? (
        <EmptyState compact title={en ? "No recent segments yet" : "还没有最近的翻译活动"} />
      ) : (
        <>
          <DataTable
            columns={columns}
            rows={visibleRows}
            rowKey={(seg, i) => `${seg.ts}:${seg.route_id}:${i}`}
            label={en ? "Recent translation activity" : "最近翻译活动"}
            maxHeight={showAll ? "420px" : undefined}
          />
          {inflightCoalescedText || (showAll && recentSegments.length > DEFAULT_VISIBLE_ROWS) ? (
            <div class="ov-recent-foot">
              <span class="ui-muted">
                {en
                  ? `Showing ${visibleRows.length} of ${recentSegments.length} segments (no source or translated text stored)`
                  : `显示 ${visibleRows.length} / ${recentSegments.length} 段（不记原文和译文）`}
              </span>
              {inflightCoalescedText ? <span class="ui-muted">{inflightCoalescedText}</span> : null}
            </div>
          ) : null}
        </>
      )}
    </Section>
  );
}
