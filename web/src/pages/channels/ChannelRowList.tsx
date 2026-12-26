// 渠道路由列表渲染：表头 + 可拖动行（# / 渠道 / 模型 / 状态 / 最近测试 / 行尾操作与更多菜单）。
import type { RefObject } from "preact";
import { Button, IconActivity, IconRefresh, IconTrash, Switch } from "@shared/design-system";
import { LOCAL_ROUTE_ID, type ChannelView, type RouteHealth } from "../../llm-types";
import type { RouteId, StatusResponse } from "../../types";
import { IconArrowDown, IconArrowUp, IconEdit, IconGrip, IconPower } from "../../ui/icons";
import { Menu } from "../../ui/overlays";
import { IconButton, Tag } from "../../ui/primitives";
import { StatusText } from "../../ui/status-text";
import {
  normalizeErrorDetail,
  probeErrorMessage,
  type ChannelRowFeedback,
  type SessionTestOutcome,
} from "./channel-errors";
import {
  compactErrorPhrase,
  formatChannelRowTypeTag,
  formatLastTestSummary,
  getLocalRowControls,
  shouldShowKindTag,
  toneToStatusState,
} from "./channel-display";
import {
  deriveChannelStatus,
  deriveLocalStatus,
  formatConcurrencyLine,
  isLocalStandby,
  pickLastTest,
  servingRouteId,
  type ChannelTone,
} from "./channel-route";

export interface RouteRow {
  id: string;
  inRoute: boolean;
  channel?: ChannelView;
}

export type DropTarget = { id: string; pos: "before" | "after" } | null;

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function ChannelRowList({
  rows,
  data,
  health,
  metrics,
  localDeployed,
  tests,
  rowFeedback,
  testingIds,
  fetchingIds,
  editingChannelId,
  dragId,
  armedId,
  drop,
  now,
  en,
  lang,
  listRef,
  formatRuntimeState,
  onSetDragId,
  onSetArmedId,
  onSetDrop,
  onDropOn,
  onMove,
  onToggleRoute,
  onTest,
  onEdit,
  onFetchModels,
  onShowDetails,
  onRequestDelete,
  onNavigate,
}: {
  rows: RouteRow[];
  data: StatusResponse;
  health: Record<string, RouteHealth>;
  metrics: { firstEnabledId: string | null; orderLabels: Record<string, string> };
  localDeployed: boolean;
  tests: Record<string, SessionTestOutcome>;
  rowFeedback: Record<string, ChannelRowFeedback>;
  testingIds: Record<string, boolean>;
  fetchingIds: Record<string, boolean>;
  editingChannelId?: string;
  dragId: string | null;
  armedId: string | null;
  drop: DropTarget;
  now: number;
  en: boolean;
  lang: "en" | "zh-CN";
  listRef: RefObject<HTMLOListElement | null>;
  formatRuntimeState: (state: StatusResponse["status"]["state"]) => string;
  onSetDragId: (id: string | null) => void;
  onSetArmedId: (id: string | null) => void;
  onSetDrop: (next: DropTarget | ((prev: DropTarget) => DropTarget)) => void;
  onDropOn: (targetId: string, pos: "before" | "after") => void;
  onMove: (id: string, delta: number) => void;
  onToggleRoute: (row: RouteRow, on: boolean) => void;
  onTest: (ch: ChannelView) => void;
  onEdit: (ch: ChannelView) => void;
  onFetchModels: (ch: ChannelView) => void;
  onShowDetails: (row: RouteRow) => void;
  onRequestDelete: (ch: ChannelView) => void;
  onNavigate: (route: RouteId, subPath?: string) => void;
}) {
  const inRouteLen = rows.filter((r) => r.inRoute).length;
  const localControls = getLocalRowControls(localDeployed, en);
  const rowEntries = rows.map((row) => {
    const isLocal = row.id === LOCAL_ROUTE_ID;
    const ch = row.channel;
    const h = health[row.id];
    const lastTest = ch ? pickLastTest(ch, tests[row.id]) : null;
    const local = isLocal
      ? deriveLocalStatus({
          hasModel: Boolean(data.settings.model),
          hasEngine: Boolean(data.settings.engine),
          autoStart: Boolean(data.settings.auto_start),
          state: data.status.state,
          stateLabel: formatRuntimeState(data.status.state),
          error: data.status.error,
          health: h,
          backend: data.status.backend || data.selected_backend,
          standby: row.inRoute
            ? isLocalStandby({ rows, health, localDeployed, localState: data.status.state, primaryRoute: data.primary_route })
            : false,
          now,
          en,
        })
      : undefined;
    const status = local ?? deriveChannelStatus({ channel: ch!, inRoute: row.inRoute, health: h, lastTest, now, en });
    return { row, isLocal, ch, h, lastTest, local, status };
  });
  const statusById: Record<string, { tone: ChannelTone }> = {};
  for (const entry of rowEntries) statusById[entry.row.id] = entry.status;
  const activeServingId = servingRouteId(rows, statusById, { localDeployed });
  const hasLocalFault = rowEntries.some(
    (entry) => entry.isLocal && localDeployed && toneToStatusState(entry.status.tone) === "fault",
  );

  return (
    <>
      <div class={hasLocalFault ? "ch-list-head ch-list-has-local-fault" : "ch-list-head"} aria-hidden="true">
        <span />
        <span class="ch-head-order">#</span>
        <span>{en ? "Channel" : "渠道"}</span>
        <span>{en ? "Model" : "模型"}</span>
        <span>{en ? "Status" : "状态"}</span>
        <span>{en ? "Last test" : "最近测试"}</span>
        <span>{en ? "Actions" : "操作"}</span>
      </div>
      <ol class="rt-list" ref={listRef} aria-label={en ? "Channels" : "渠道"}>
        {rowEntries.map(({ row, isLocal, ch, h, lastTest, local, status }, index) => {
          const isActivePrimary = row.id === activeServingId;
          const statusLabel = isActivePrimary ? (en ? "OK · active" : "正常 · 正在承接") : status.text;
          const name = isLocal ? (en ? "Local model" : "本地模型") : ch!.label || hostOf(ch!.base_url);
          const enabled = isLocal ? localDeployed && row.inRoute : Boolean(ch!.enabled && row.inRoute);
          const isEditingRow = Boolean(!isLocal && editingChannelId === row.id);
          const fb = !isLocal ? rowFeedback[row.id] : undefined;
          const subError =
            !isLocal && (h?.state === "failed" || h?.state === "cooldown" || h?.state === "half_open") && h.last_error
              ? probeErrorMessage(h.last_error, lang, h.last_error_detail)
              : "";
          const fbError = fb && fb.tone !== "ok" ? fb.text : "";
          const reasonLine = isLocal ? (!localDeployed ? "" : local?.sub || "") : fbError || subError;
          const reasonShort = compactErrorPhrase(reasonLine);
          const humanHealthDetail = normalizeErrorDetail(h?.last_error_detail);
          const statusTitle = [local?.detail || status.detail, fb?.detail || humanHealthDetail, reasonLine !== reasonShort ? reasonLine : ""]
            .filter(Boolean)
            .join(" · ");
          const hostLine = !isLocal ? hostOf(ch!.base_url) : "";
          const concurrencyLine = !isLocal
            ? formatConcurrencyLine(h, en, { enabled, kind: ch!.kind, now })
            : "";
          const lastTestInfo = !isLocal
            ? formatLastTestSummary(lastTest, { channelLabel: ch!.label, model: ch!.model, kind: ch!.kind, en, now })
            : formatLastTestSummary(null, { en, now });
          const kindLabel = formatChannelRowTypeTag(isLocal, ch?.kind, en);
          const showKindTag = shouldShowKindTag(name, kindLabel);
          const modelEmpty = isLocal && !data.settings.model;
          const localFailed = isLocal && localDeployed && toneToStatusState(status.tone) === "fault";
          const canMoveUp = row.inRoute && index > 0;
          const canMoveDown = row.inRoute && index < inRouteLen - 1;

          return (
            <li
              key={row.id}
              data-row={row.id}
              data-first={row.id === metrics.firstEnabledId ? "" : undefined}
              class={hasLocalFault ? "rt-row ch-row ch-row-has-local-fault" : "rt-row ch-row"}
              data-disabled={enabled ? undefined : ""}
              data-dragging={dragId === row.id ? "" : undefined}
              data-drop={drop?.id === row.id ? drop.pos : undefined}
              draggable={row.inRoute && armedId === row.id}
              onDragStart={(e) => {
                onSetDragId(row.id);
                e.dataTransfer?.setData("text/plain", row.id);
                if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
              }}
              onDragEnd={() => {
                onSetDragId(null);
                onSetArmedId(null);
                onSetDrop(null);
              }}
              onDragOver={(e) => {
                if (!dragId || !row.inRoute || dragId === row.id) return;
                e.preventDefault();
                const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                const pos = e.clientY < r.top + r.height / 2 ? "before" : "after";
                if (drop?.id !== row.id || drop.pos !== pos) onSetDrop({ id: row.id, pos });
              }}
              onDragLeave={(e) => {
                if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) {
                  onSetDrop((d) => (d?.id === row.id ? null : d));
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (drop) onDropOn(drop.id, drop.pos);
                onSetDrop(null);
              }}
            >
              <span
                class="rt-grip"
                aria-hidden="true"
                style={row.inRoute ? undefined : { visibility: "hidden" }}
                onPointerDown={() => onSetArmedId(row.id)}
                onPointerUp={() => onSetArmedId(null)}
                title={en ? "Drag to reorder" : "拖动调整顺序"}
              >
                <IconGrip size={16} />
              </span>

              <span
                class="rt-order"
                aria-label={
                  metrics.orderLabels[row.id] && metrics.orderLabels[row.id] !== "—"
                    ? en
                      ? `Position ${metrics.orderLabels[row.id]}`
                      : `第 ${metrics.orderLabels[row.id]} 位`
                    : undefined
                }
                aria-hidden={metrics.orderLabels[row.id] === "—" ? "true" : undefined}
              >
                {metrics.orderLabels[row.id] ?? "—"}
              </span>

              <div class="ch-channel-cell">
                <div class="rt-title">
                  <span class="rt-name" title={name}>
                    {name}
                  </span>
                  {showKindTag ? (
                    <span class="rt-tags">
                      <Tag>{kindLabel}</Tag>
                    </span>
                  ) : null}
                </div>
                {hostLine ? (
                  <span class="ch-host" title={ch!.base_url}>
                    {hostLine}
                  </span>
                ) : null}
              </div>

              <div class="ch-row-meta">
                <div class={modelEmpty ? "rt-model ch-model-empty" : "rt-model"}>
                  <span class="ch-cell-label" aria-hidden="true">
                    {en ? "Model" : "模型"}
                  </span>
                  <span class="rt-model-name" title={isLocal ? data.settings.model : ch!.model}>
                    {isLocal
                      ? data.settings.model || (en ? "No model" : "未选模型")
                      : ch!.kind === "deepl"
                        ? "DeepL API"
                        : ch!.model}
                  </span>
                  {concurrencyLine ? <span class="rt-sub rt-concurrency">{concurrencyLine}</span> : null}
                </div>

                <div class="ch-status-cell">
                  <span class="ch-cell-label" aria-hidden="true">
                    {en ? "Status" : "状态"}
                  </span>
                  {isLocal && localControls.showDeployLink ? (
                    <div class="ch-status-inline">
                      <StatusText
                        state="unknown"
                        label={statusLabel}
                        title={statusTitle || undefined}
                        lang={lang}
                      />
                      <span class="ch-status-sep" aria-hidden="true">
                        ·
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        class="ch-deploy-link"
                        onClick={() => onNavigate("local-models", "instances")}
                      >
                        {localControls.deployLabel}
                      </Button>
                    </div>
                  ) : (
                    <>
                      <StatusText
                        state={isActivePrimary ? "ok" : toneToStatusState(status.tone)}
                        label={statusLabel}
                        title={statusTitle || undefined}
                        lang={lang}
                      />
                      {reasonShort ? (
                        <span class="ch-status-reason" title={statusTitle || reasonLine}>
                          {reasonShort}
                        </span>
                      ) : null}
                    </>
                  )}
                </div>

                {!isLocal && testingIds[row.id] ? (
                  <span class="rt-latency">
                    <span class="ch-cell-label" aria-hidden="true">
                      {en ? "Last test" : "最近测试"}
                    </span>
                    <span class="ch-latency-value">{en ? "Testing…" : "测试中…"}</span>
                  </span>
                ) : (
                  <span class="rt-latency" title={lastTestInfo.title}>
                    <span class="ch-cell-label" aria-hidden="true">
                      {en ? "Last test" : "最近测试"}
                    </span>
                    <span class="ch-latency-value">{lastTestInfo.text}</span>
                  </span>
                )}
              </div>

              <div class={localFailed ? "ch-row-actions ch-row-actions-fault" : "ch-row-actions"}>
                <label class="ui-sr-only" for={`rt-switch-${row.id}`}>
                  {en ? `Use ${name}` : `启用${name}`}
                </label>
                <Switch
                  id={`rt-switch-${row.id}`}
                  checked={enabled}
                  disabled={isLocal && localControls.switchDisabled}
                  onChange={(v) => void onToggleRoute(row, v)}
                />
                {!isLocal ? (
                  <>
                    <IconButton
                      label={
                        isEditingRow
                          ? en
                            ? `Test connection: ${name} (editing)`
                            : `测试连接：${name}（正在编辑）`
                          : en
                            ? `Test connection: ${name}`
                            : `测试连接：${name}`
                      }
                      icon={<IconActivity size={14} />}
                      busy={Boolean(testingIds[row.id])}
                      disabled={Boolean(testingIds[row.id]) || isEditingRow}
                      onClick={() => onTest(ch!)}
                    />
                    <IconButton
                      label={en ? `Edit ${name}` : `编辑${name}`}
                      icon={<IconEdit size={14} />}
                      onClick={() => onEdit(ch!)}
                    />
                  </>
                ) : localFailed ? (
                  <div class="ch-local-fault-actions">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => onNavigate("tasks", "logs/engine")}
                    >
                      {en ? "View logs" : "查看日志"}
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => onNavigate("local-models", "instances")}
                    >
                      {en ? "Fix" : "修复"}
                    </Button>
                  </div>
                ) : (
                  <>
                    <span class="ch-action-spacer" aria-hidden="true" />
                    <span class="ch-action-spacer" aria-hidden="true" />
                  </>
                )}
                {isLocal ? (
                  <Menu
                    label={en ? `More actions for ${name}` : `${name}的更多操作`}
                    items={[
                      ...(row.inRoute
                        ? [
                            {
                              key: "move-up",
                              label: en ? "Move up" : "上移",
                              icon: <IconArrowUp size={14} />,
                              disabled: !canMoveUp,
                              onSelect: () => onMove(row.id, -1),
                            },
                            {
                              key: "move-down",
                              label: en ? "Move down" : "下移",
                              icon: <IconArrowDown size={14} />,
                              disabled: !canMoveDown,
                              onSelect: () => onMove(row.id, 1),
                            },
                          ]
                        : []),
                      {
                        key: "details",
                        label: en ? "Details" : "详情",
                        onSelect: () => onShowDetails(row),
                      },
                      {
                        key: "deployments",
                        label: localControls.deployLabel,
                        icon: <IconEdit size={14} />,
                        onSelect: () => onNavigate("local-models", "instances"),
                      },
                    ]}
                  />
                ) : (
                  <Menu
                    label={en ? `More actions for ${name}` : `${name}的更多操作`}
                    items={[
                      {
                        key: "details",
                        label: en ? "Details" : "详情",
                        onSelect: () => onShowDetails(row),
                      },
                      ...(ch!.kind === "llm"
                        ? [
                            {
                              key: "models",
                              label: en ? "Fetch model list" : "拉取模型列表",
                              icon: <IconRefresh size={14} />,
                              disabled: Boolean(fetchingIds[row.id]),
                              onSelect: () => onFetchModels(ch!),
                            },
                          ]
                        : []),
                      ...(row.inRoute
                        ? [
                            {
                              key: "move-up",
                              label: en ? "Move up" : "上移",
                              icon: <IconArrowUp size={14} />,
                              disabled: !canMoveUp,
                              onSelect: () => onMove(row.id, -1),
                            },
                            {
                              key: "move-down",
                              label: en ? "Move down" : "下移",
                              icon: <IconArrowDown size={14} />,
                              disabled: !canMoveDown,
                              onSelect: () => onMove(row.id, 1),
                            },
                          ]
                        : []),
                      {
                        key: "toggle",
                        label: enabled ? (en ? "Disable" : "停用") : en ? "Enable" : "启用",
                        icon: <IconPower size={14} />,
                        onSelect: () => void onToggleRoute(row, !enabled),
                      },
                      {
                        key: "delete",
                        label: en ? "Delete" : "删除",
                        icon: <IconTrash size={14} />,
                        danger: true,
                        onSelect: () => onRequestDelete(ch!),
                      },
                    ]}
                  />
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </>
  );
}
