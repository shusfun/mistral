import {
  Button,
  IconChevronRight,
  IconExternalLink,
  IconPlay,
  IconRefresh,
  IconSquare,
} from "@shared/design-system";
import { formatDuration } from "@shared/design-system/format";
import { selectOverviewRouteRows } from "../../overview-view";
import type { RouteId } from "../../types";
import { DataTable, type Column } from "../../ui/data-table";
import { Menu, type MenuItem } from "../../ui/overlays";
import { Section, Tag } from "../../ui/primitives";
import { StatusText } from "../../ui/status-text";
import { buildChannelHealthRows, type ChannelHealthRow } from "./channel-health-model";

export { buildChannelHealthRows, type ChannelHealthRow };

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
      width: "44px",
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
      width: "84px",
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
        return (
          <span class="ov-status-cell">
            <StatusText state={r.state} label={r.statusText} title={r.tooltip} lang={uiLang} />
            {r.detail ? (
              <span class="ov-status-sub" title={r.tooltip || r.detail}>
                {r.detail}
              </span>
            ) : null}
          </span>
        );
      },
    },
    {
      key: "latency",
      header: en ? "Recent latency" : "最近耗时",
      align: "end",
      width: "88px",
      priority: "secondary",
      render: (r) => (
        <span class="ui-num ui-muted">
          {r.latencyMs !== null && r.latencyMs > 0 ? formatDuration(r.latencyMs, uiLang) : "—"}
        </span>
      ),
    },
    {
      key: "actions",
      header: en ? "Actions" : "操作",
      align: "end",
      actions: true,
      width: "196px",
      render: (r) => {
        const menuItems = getRowMenu(r);
        if (r.actions.length === 0 && menuItems.length === 0) return null;
        return (
          <span class="ov-row-actions">
            {r.actions.map((act) => (
              <Button
                key={act.kind}
                size="sm"
                variant="secondary"
                onClick={() => onNavigate(act.route, act.subPath)}
              >
                {act.label}
              </Button>
            ))}
            {menuItems.length > 0 ? (
              <Menu
                label={en ? "More actions" : "更多操作"}
                items={menuItems}
                triggerClass="ui-icon-btn ghost sm ui-table-menu-btn"
              />
            ) : null}
          </span>
        );
      },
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
