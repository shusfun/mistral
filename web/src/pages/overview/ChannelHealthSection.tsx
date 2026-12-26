import {
  Button,
  IconChevronRight,
  IconExternalLink,
  IconPlay,
  IconRefresh,
  IconSquare,
  resolveError,
} from "@shared/design-system";
import { formatDuration } from "@shared/design-system/format";
import {
  deriveChannelStatus,
  deriveLocalStatus,
  isLocalStandby,
  isRouteParticipating,
  pickLastTest,
  type RouteRowLike,
} from "../../channel-status";
import { humanizeChannelKind } from "../../format";
import { formatRuntimeState, formatStage, type ManagerLocale } from "../../i18n";
import { LOCAL_ROUTE_ID, type RouteHealth } from "../../llm-types";
import {
  classifyRouteIssue,
  formatRouteRepairTarget,
  formatThrottleText,
  selectOverviewRouteRows,
  type RouteIssueLevel,
} from "../../overview-view";
import type { RouteId, StatusResponse } from "../../types";
import { DataTable, type Column } from "../../ui/data-table";
import type { MenuItem } from "../../ui/overlays";
import { Section, Tag, type Tone } from "../../ui/primitives";
import { StatusText, type StatusState } from "../../ui/status-text";
import { formatRetryCountdown } from "./hero-model";

export interface ChannelHealthRow {
  id: string;
  name: string;
  model: string;
  kindLabel: string;
  state: StatusState;
  statusText: string;
  detail: string;
  tooltip?: string;
  participating: boolean;
  isPrimary: boolean;
  isLocal: boolean;
  undeployed: boolean;
  orderLabel: string;
  latencyMs: number | null;
  issueLevel: RouteIssueLevel;
}

function compactReason(raw: string): string {
  return raw.split(/[，。,；;（(]|\.\s+|\.$/)[0].trim() || raw.trim();
}

function mapToneToStatusState(tone: Tone, isPrimary: boolean): StatusState {
  if (tone === "error") return "fault";
  if (tone === "warn") return "attention";
  if (tone === "busy") return "active";
  if (tone === "off") return "off";
  if (tone === "ok") return isPrimary ? "active" : "ok";
  return "unknown";
}

function formatCooldownStatus(
  rh: RouteHealth | undefined,
  now: number,
  uiLang: "zh-CN" | "en",
): { label: string; detail: string } {
  const en = uiLang === "en";
  const cd = formatRetryCountdown(rh?.until, now, en);
  const label = cd
    ? en
      ? `Cooling down · retry in ${cd}`
      : `冷却中 · ${cd}后重试`
    : en
      ? "Cooling down"
      : "冷却中";
  const parts: string[] = [];
  if (rh?.last_error) {
    const shortErr = compactReason(resolveError(rh.last_error, uiLang).message);
    if (shortErr) {
      const count = typeof rh.failures === "number" && rh.failures > 0 ? rh.failures : 0;
      parts.push(
        count > 0
          ? en
            ? `${shortErr} (${count}x)`
            : `${shortErr}（${count} 次）`
          : shortErr,
      );
    }
  }
  const throttled = formatThrottleText(rh?.limit_cooldown_until, now, en);
  if (throttled) parts.push(throttled);
  return { label, detail: parts.join(" · ") };
}

export function buildChannelHealthRows({
  data,
  routeRows,
  orderLabels,
  health,
  ready,
  now,
  locale,
  uiLang,
  latencyMap,
}: {
  data: StatusResponse;
  routeRows: readonly RouteRowLike[];
  orderLabels: Record<string, string>;
  health: Record<string, RouteHealth>;
  ready: boolean;
  now: number;
  locale: ManagerLocale;
  uiLang: "zh-CN" | "en";
  latencyMap: ReadonlyMap<string, number>;
}): ChannelHealthRow[] {
  const en = uiLang === "en";
  const st = data.status;
  const isTransitioning = st.state === "starting" || st.state === "loading";
  const isRunning = st.state === "running";
  const hasModel = Boolean(data.model_revision);
  const hasEngine = Boolean(data.settings.engine);
  const primaryId = data.primary_route?.id || "";
  const hasPrimary = data.primary_route?.kind === "cloud" || data.primary_route?.kind === "local";

  return routeRows.map((row) => {
    const participating = isRouteParticipating(row, ready);
    const rh = health[row.id];
    const isPrimary = hasPrimary && Boolean(primaryId) && row.id === primaryId;
    const throttledText = formatThrottleText(rh?.limit_cooldown_until, now, en);
    const latencyMs = latencyMap.get(row.id) ?? null;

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
          rows: routeRows as RouteRowLike[],
          health,
          localDeployed: ready,
          localState: st.state,
          primaryRoute: data.primary_route,
        }),
        now,
        en,
      });

      let tone: Tone = local.tone;
      let statusText = local.text;
      let detail = "";
      if (!ready) {
        statusText = en ? "Not deployed" : "未部署";
      } else if (rh?.state === "cooldown") {
        const cdInfo = formatCooldownStatus(rh, now, uiLang);
        tone = "warn";
        statusText = cdInfo.label;
        detail = cdInfo.detail;
      } else if (rh?.state === "half_open") {
        tone = "warn";
        statusText = rh.probing
          ? en
            ? "Trying recovery"
            : "正在试探恢复"
          : en
            ? "Waiting to try recovery"
            : "等待试探恢复";
      } else if (tone === "error") {
        detail = local.sub ? compactReason(local.sub) : en ? "Action required" : "需处理";
      } else if (throttledText) {
        tone = "warn";
        detail = throttledText;
      } else if (isPrimary && isRunning) {
        statusText = en ? "Serving" : "正在承接";
      } else if (!isRunning && data.primary_route?.kind === "cloud" && participating) {
        detail = en ? "Standby" : "备用";
      }

      const issueLevel = classifyRouteIssue({ tone, health: rh, participating }, now);
      return {
        id: row.id,
        name: en ? "Local model" : "本地模型",
        model: data.settings.model || "",
        kindLabel: humanizeChannelKind("local", uiLang),
        state: !ready ? "off" : mapToneToStatusState(tone, isPrimary),
        statusText,
        detail,
        tooltip: local.detail,
        participating,
        isPrimary,
        isLocal: true,
        undeployed: !ready,
        orderLabel: orderLabels[row.id] ?? "–",
        latencyMs,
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
    let statusText = derived.text;
    let detail = "";
    if (!participating) {
      detail = en ? "Disabled" : "已停用";
    } else if (rh?.state === "cooldown") {
      const cdInfo = formatCooldownStatus(rh, now, uiLang);
      tone = "warn";
      statusText = cdInfo.label;
      detail = cdInfo.detail;
    } else if (rh?.state === "half_open") {
      tone = "warn";
      statusText = rh.probing
        ? en
          ? "Trying recovery"
          : "正在试探恢复"
        : en
          ? "Waiting to try recovery"
          : "等待试探恢复";
    } else if (tone === "error") {
      if (!ch.has_key) {
        detail = en ? "Key missing" : "缺少 Key";
      } else if (rh?.last_error) {
        detail = compactReason(resolveError(rh.last_error, uiLang).message);
      }
    } else if (throttledText) {
      tone = "warn";
      detail = throttledText;
    } else if (isPrimary) {
      statusText = en ? "Serving" : "正在承接";
    }

    const issueLevel = classifyRouteIssue({ tone, health: rh, participating }, now);
    return {
      id: row.id,
      name: ch.label,
      model: ch.kind === "deepl" ? "DeepL" : ch.model || "",
      kindLabel: humanizeChannelKind(ch.kind === "deepl" ? "deepl" : ch.protocol || ch.kind, uiLang),
      state: mapToneToStatusState(tone, isPrimary),
      statusText,
      detail,
      tooltip: derived.detail,
      participating,
      isPrimary,
      isLocal: false,
      undeployed: false,
      orderLabel: orderLabels[row.id] ?? "–",
      latencyMs,
      issueLevel,
    };
  });
}

export function ChannelHealthSection({
  rows,
  showAllRoutes,
  onToggleShowAll,
  ready,
  localState,
  busyMap,
  uiLang,
  onNavigate,
  onRuntimeAction,
  onQuickTest,
  onOpenWebUI,
}: {
  rows: readonly ChannelHealthRow[];
  showAllRoutes: boolean;
  onToggleShowAll: () => void;
  ready: boolean;
  localState: string;
  busyMap: {
    start: boolean;
    stop: boolean;
    restart: boolean;
    test: boolean;
  };
  uiLang: "zh-CN" | "en";
  onNavigate: (route: RouteId, subPath?: string) => void;
  onRuntimeAction: (action: "start" | "stop" | "restart") => void;
  onQuickTest: () => void;
  onOpenWebUI: () => void;
}) {
  const en = uiLang === "en";
  const selection = selectOverviewRouteRows(rows, 5);
  const displayed = showAllRoutes ? rows : selection.visible;
  const isRunning = localState === "running";
  const isTransitioning = localState === "starting" || localState === "loading";
  const isCooldown = localState === "cooldown";

  const columns: Column<ChannelHealthRow>[] = [
    {
      key: "order",
      header: "#",
      width: "52px",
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
      key: "channel",
      header: en ? "Channel" : "渠道",
      render: (r) => (
        <div class="ov-channel-cell">
          <div class="ov-channel-title-line">
            <span class={r.participating ? "ov-route-name" : "ov-route-name ui-muted"} title={r.name}>
              {r.name}
            </span>
            {r.isPrimary ? <Tag tone="accent">{en ? "Primary" : "主"}</Tag> : null}
          </div>
          {r.model ? (
            <span class="ov-model-sub" title={r.model}>
              {r.model}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: "kind",
      header: en ? "Type" : "类型",
      width: "100px",
      priority: "secondary",
      render: (r) => <span class="ui-muted">{r.kindLabel}</span>,
    },
    {
      key: "status",
      header: en ? "Status" : "状态",
      render: (r) => {
        if (r.undeployed) {
          return (
            <span class="ov-status-cell">
              <StatusText state="off" label={en ? "Not deployed" : "未部署"} lang={uiLang} />
              <span class="ui-muted">·</span>
              <Button
                size="sm"
                variant="ghost"
                class="ov-inline-link"
                onClick={() => onNavigate("local-models", "instances")}
              >
                {en ? "Deploy" : "去部署"}
              </Button>
            </span>
          );
        }
        const repairTarget = formatRouteRepairTarget(r.id, ready);
        return (
          <span class="ov-status-cell">
            <StatusText state={r.state} label={r.statusText} title={r.tooltip} lang={uiLang} />
            {r.detail ? (
              <span class="ov-status-sub" title={r.tooltip || r.detail}>
                {r.detail}
              </span>
            ) : null}
            {r.state === "fault" ? (
              <Button
                size="sm"
                variant="ghost"
                class="ov-inline-link"
                onClick={() => onNavigate(repairTarget.route, repairTarget.subPath)}
              >
                {en ? "Fix" : "修复"}
              </Button>
            ) : null}
          </span>
        );
      },
    },
    {
      key: "latency",
      header: en ? "Recent latency" : "最近耗时",
      align: "end",
      width: "104px",
      priority: "secondary",
      render: (r) => (
        <span class="ui-num ui-muted">
          {r.latencyMs !== null && r.latencyMs > 0 ? formatDuration(r.latencyMs, uiLang) : "—"}
        </span>
      ),
    },
  ];

  const getRowMenu = (r: ChannelHealthRow): MenuItem[] => {
    if (!r.isLocal) return [];
    const items: MenuItem[] = [];
    if (!ready) {
      items.push({
        key: "deploy",
        label: en ? "Go to Models & Runtime" : "去下载运行时和模型",
        onSelect: () => onNavigate("local-models", "models"),
      });
      return items;
    }
    items.push({
      key: "test",
      label: en ? "Test local model" : "测试本地模型",
      disabled: busyMap.test,
      onSelect: onQuickTest,
    });
    if (isRunning) {
      items.push({
        key: "webui",
        label: en ? "Open WebUI" : "打开 WebUI",
        icon: <IconExternalLink size={14} />,
        onSelect: onOpenWebUI,
      });
      items.push({
        key: "restart",
        label: en ? "Restart" : "重启",
        icon: <IconRefresh size={14} />,
        disabled: busyMap.restart,
        onSelect: () => onRuntimeAction("restart"),
      });
    }
    if (isRunning || isTransitioning) {
      items.push({
        key: "stop",
        label: isTransitioning ? (en ? "Cancel start" : "取消启动") : en ? "Stop" : "停止",
        icon: <IconSquare size={14} />,
        danger: true,
        disabled: busyMap.stop,
        onSelect: () => onRuntimeAction("stop"),
      });
    } else {
      items.push({
        key: "start",
        label: isCooldown ? (en ? "Retry now" : "立即重试") : en ? "Start" : "启动",
        icon: <IconPlay size={14} />,
        disabled: busyMap.start,
        onSelect: () => onRuntimeAction("start"),
      });
    }
    items.push({
      key: "cache",
      label: en ? "Manage cache" : "缓存管理",
      onSelect: () => onNavigate("cache"),
    });
    return items;
  };

  return (
    <Section
      title={en ? "Channel health" : "渠道健康"}
      actions={
        <Button size="sm" variant="ghost" onClick={() => onNavigate("channels")}>
          {en ? "Manage channels" : "管理渠道"}
          <IconChevronRight size={14} />
        </Button>
      }
      flush
    >
      <DataTable
        columns={columns}
        rows={displayed}
        rowKey={(r) => r.id}
        label={en ? "Channel health" : "渠道健康"}
        maxHeight="360px"
        fixedLayout
        rowMenu={getRowMenu}
        rowClassName={(r) => (!r.participating ? "ov-route-row-disabled" : undefined)}
        empty={
          <span class="ui-muted">
            {en ? "No channels configured yet." : "还没有配置任何翻译渠道。"}
          </span>
        }
      />
      {selection.hiddenCount > 0 ? (
        <div class="ov-recent-foot">
          <span class="ui-muted">
            {showAllRoutes
              ? en
                ? `Showing all ${rows.length} channels`
                : `已展开全部 ${rows.length} 个渠道`
              : en
                ? `${selection.hiddenCount} more normal channel(s) hidden`
                : `还有 ${selection.hiddenCount} 个正常渠道`}
          </span>
          <Button size="sm" variant="ghost" onClick={onToggleShowAll}>
            {showAllRoutes ? (en ? "Collapse" : "收起") : en ? "Show all" : "展开全部"}
          </Button>
        </div>
      ) : null}
    </Section>
  );
}
