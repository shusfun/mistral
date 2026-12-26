// 渠道管理页：故障横幅、路由列表（拖动 + 更多菜单排序）、行内测试/编辑、单条危险确认与切页保活编辑抽屉。
import { useEffect, useRef, useState } from "preact/hooks";
import { Button, Dialog, FeedbackBanner, IconPlus, StateBlock } from "@shared/design-system";
import { ChannelEditor } from "../components/ChannelEditor";
import { formatRuntimeState, type ManagerLocale } from "../i18n";
import { effectiveProtocol, protocolLabel } from "../llm-api";
import { LOCAL_ROUTE_ID, type ChannelView } from "../llm-types";
import type { RouteId, StatusResponse } from "../types";
import { DangerConfirm } from "../ui/danger-confirm";
import { FaultBanner } from "../ui/fault-banner";
import { IconRoute } from "../ui/icons";
import { EmptyState, PageHeader, Section, Skeleton } from "../ui/primitives";
import { StatusText } from "../ui/status-text";
import { formatChannelRowTypeTag } from "./channels/channel-display";
import { channelEditorDraftStore } from "./channels/channel-draft";
import { ChannelRowList, type DropTarget, type RouteRow } from "./channels/ChannelRowList";
import { formatRouteSummary } from "./channels/channel-route";
import { useChannelsController } from "./channels/useChannelsController";
import "./channels/channels.css";

export function ChannelsPage({
  data,
  subPath = "",
  onConsumeSubPath,
  locale,
  onNavigate,
  active = true,
}: {
  data: StatusResponse;
  subPath?: string;
  onConsumeSubPath?: () => void;
  locale: ManagerLocale;
  onNavigate: (route: RouteId, subPath?: string) => void;
  active?: boolean;
}) {
  const en = locale === "en-US";
  const lang = en ? "en" : "zh-CN";
  const [editing, setEditing] = useState<{ channel?: ChannelView } | null>(() => {
    const saved = channelEditorDraftStore.getEditing();
    return saved.open ? { channel: saved.channel } : null;
  });
  const [detailRow, setDetailRow] = useState<RouteRow | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [armedId, setArmedId] = useState<string | null>(null);
  const [drop, setDrop] = useState<DropTarget>(null);
  const listRef = useRef<HTMLOListElement>(null);

  const ctrl = useChannelsController({ data, active, en, lang });

  const openEditor = (target: { channel?: ChannelView }) => {
    channelEditorDraftStore.setEditing({ open: true, channel: target.channel });
    setEditing(target);
  };

  const closeEditor = () => {
    channelEditorDraftStore.clear();
    setEditing(null);
  };

  useEffect(() => {
    if (!active || !subPath) return;
    if (subPath === "new") {
      openEditor({});
      onConsumeSubPath?.();
      return;
    }
    if (subPath.startsWith("edit:")) {
      if (!ctrl.state) return;
      const targetId = subPath.slice("edit:".length);
      const found = ctrl.state.channels.find((c) => c.id === targetId);
      if (found) openEditor({ channel: found });
      onConsumeSubPath?.();
    }
  }, [active, subPath, ctrl.state]);

  const channelCount = ctrl.state?.channels.length || 0;
  const faultChannel =
    ctrl.faultBanner && !ctrl.faultBanner.isLocal
      ? ctrl.state?.channels.find((c) => c.id === ctrl.faultBanner!.routeId)
      : undefined;
  const faultChannelRetrying = Boolean(faultChannel && ctrl.testingIds[faultChannel.id]);

  return (
    <section class="panel mg-section">
      <PageHeader
        title={en ? "Channels" : "渠道"}
        meta={ctrl.state ? <span>{formatRouteSummary(ctrl.metrics, en)}</span> : null}
        description={
          en
            ? "Used in order: when an earlier channel is unavailable, the next one takes over. Drag rows or use Move up / Move down in “…” to reorder."
            : "按顺序使用：排在前面的不可用时，自动改用下一个。可拖动或在「…」里上移、下移。"
        }
        actions={
          ctrl.state && channelCount > 0 ? (
            <Button
              size="sm"
              variant="primary"
              icon={<IconPlus size={14} />}
              onClick={() => openEditor({})}
            >
              {en ? "Add channel" : "添加渠道"}
            </Button>
          ) : null
        }
      />

      {ctrl.faultBanner ? (
        <div class="ch-fault-wrap">
          <FaultBanner
            tone={ctrl.faultBanner.tone}
            reason={ctrl.faultBanner.reason}
            impact={ctrl.faultBanner.impact || undefined}
            action={
              faultChannel
                ? {
                    label: faultChannelRetrying
                      ? en
                        ? "Retrying…"
                        : "重试中…"
                      : ctrl.faultBanner.actionLabel,
                    busy: faultChannelRetrying,
                    onClick: () => {
                      if (!faultChannelRetrying) void ctrl.runTest(faultChannel);
                    },
                  }
                : ctrl.faultBanner.isLocal
                  ? {
                      label: en ? "Go deploy" : "去部署",
                      onClick: () => onNavigate("local-models", "instances"),
                    }
                  : undefined
            }
            lang={lang}
          />
        </div>
      ) : null}

      <FeedbackBanner scope="channels" lang={lang} />

      {ctrl.loadError && !ctrl.state ? (
        <StateBlock
          kind="failed"
          title={en ? "Could not load channels" : "渠道列表加载失败"}
          message={ctrl.loadError}
          onRetry={() => void ctrl.load()}
          lang={lang}
        />
      ) : (
        <Section title={en ? "Channels" : "渠道"} flush>
          {!ctrl.state ? (
            <Skeleton rows={3} height={60} label={en ? "Loading channels" : "正在加载渠道"} />
          ) : (
            <>
              <ChannelRowList
                rows={ctrl.rows}
                data={data}
                health={ctrl.health}
                metrics={ctrl.metrics}
                localDeployed={ctrl.localDeployed}
                tests={ctrl.tests}
                rowFeedback={ctrl.rowFeedback}
                testingIds={ctrl.testingIds}
                fetchingIds={ctrl.fetchingIds}
                editingChannelId={editing?.channel?.id}
                dragId={dragId}
                armedId={armedId}
                drop={drop}
                now={ctrl.now}
                en={en}
                lang={lang}
                listRef={listRef}
                formatRuntimeState={(st) => formatRuntimeState(locale, st)}
                onSetDragId={setDragId}
                onSetArmedId={setArmedId}
                onSetDrop={setDrop}
                onDropOn={(targetId, pos) => ctrl.dropOn(dragId, targetId, pos)}
                onMove={ctrl.move}
                onToggleRoute={(row, on) => void ctrl.toggleRoute(row, on)}
                onTest={(ch) => void ctrl.runTest(ch)}
                onEdit={(ch) => openEditor({ channel: ch })}
                onFetchModels={(ch) => void ctrl.fetchModels(ch)}
                onShowDetails={(row) => setDetailRow(row)}
                onRequestDelete={(ch) => ctrl.setDeleteTarget(ch)}
                onNavigate={onNavigate}
              />
              {!channelCount ? (
                <div style={{ borderTop: "1px solid var(--color-border)" }}>
                  <EmptyState
                    compact
                    icon={<IconRoute size={20} />}
                    title={en ? "No cloud channels yet" : "还没有云端渠道"}
                    action={
                      <Button size="sm" variant="primary" icon={<IconPlus size={14} />} onClick={() => openEditor({})}>
                        {en ? "Add channel" : "添加渠道"}
                      </Button>
                    }
                  >
                    {en
                      ? "Add a cloud model or DeepL as a fallback, so pages still translate while the local model is starting or busy."
                      : "加一个云端模型或 DeepL 作为后备，本地模型启动中或忙不过来时页面照样能翻译。"}
                  </EmptyState>
                </div>
              ) : null}
            </>
          )}
        </Section>
      )}

      {ctrl.state ? (
        <div class="ch-legend">
          <StatusText state="ok" label={en ? "OK" : "正常"} lang={lang} />
          <StatusText
            state="attention"
            label={en ? "Cooling down, waiting to retry, or temporary issue" : "冷却中、等待重试或临时故障"}
            lang={lang}
          />
          <StatusText
            state="fault"
            label={en ? "Key, access, quota, setup, or local engine problem — fix and test again" : "Key、权限、额度、配置或本地引擎有问题，改好后重新测试"}
            lang={lang}
          />
          <StatusText state="off" label={en ? "Disabled" : "停用"} lang={lang} />
          <StatusText state="unknown" label={en ? "Not deployed" : "未部署"} lang={lang} />
        </div>
      ) : null}

      <ChannelEditor
        open={Boolean(editing)}
        hidden={!active}
        channel={editing?.channel}
        en={en}
        lastTest={editing?.channel ? ctrl.tests[editing.channel.id] : undefined}
        onClose={closeEditor}
        onSaved={ctrl.applySaved}
        onTested={ctrl.recordTested}
      />

      <Dialog
        open={Boolean(detailRow)}
        title={
          detailRow
            ? detailRow.id === LOCAL_ROUTE_ID
              ? en
                ? "Local model details"
                : "本地模型详情"
              : detailRow.channel?.label || detailRow.channel?.base_url || (en ? "Channel details" : "渠道详情")
            : ""
        }
        lang={lang}
        onClose={() => setDetailRow(null)}
      >
        {detailRow ? (() => {
          const isLocal = detailRow.id === LOCAL_ROUTE_ID;
          const ch = detailRow.channel;
          const proto = ch ? effectiveProtocol(ch) : undefined;
          const typeLabel = formatChannelRowTypeTag(isLocal, ch?.kind, en);
          const protocolText = isLocal
            ? en
              ? "Local runtime"
              : "本地推理运行时"
            : proto?.protocol
              ? `${protocolLabel(proto.protocol)}${proto.detected ? (en ? " (auto-detected)" : "（自动探测）") : ""}`
              : ch?.kind === "llm" && ch.protocol === "auto"
                ? en
                  ? "Auto-detect (remembered after first request)"
                  : "自动探测（首次请求成功后记住）"
                : "—";
          return (
            <dl class="ch-info-list">
              <div class="ch-info-row">
                <dt class="ch-info-label">{en ? "Type" : "类型"}</dt>
                <dd class="ch-info-value">{typeLabel}</dd>
              </div>
              <div class="ch-info-row">
                <dt class="ch-info-label">{en ? "Protocol" : "协议"}</dt>
                <dd class="ch-info-value">{protocolText}</dd>
              </div>
              <div class="ch-info-row">
                <dt class="ch-info-label">{en ? "Model" : "模型"}</dt>
                <dd class="ch-info-value ui-mono">
                  {isLocal ? data.settings.model || "—" : ch?.kind === "deepl" ? "DeepL API" : ch?.model || "—"}
                </dd>
              </div>
              {!isLocal && ch?.base_url ? (
                <div class="ch-info-row">
                  <dt class="ch-info-label">{en ? "Address" : "服务地址"}</dt>
                  <dd class="ch-info-value ui-mono">{ch.base_url}</dd>
                </div>
              ) : null}
            </dl>
          );
        })() : null}
      </Dialog>

      <DangerConfirm
        open={Boolean(ctrl.deleteTarget)}
        level="single"
        title={ctrl.deleteTarget ? (en ? `Delete “${ctrl.deleteTarget.label}”?` : `删除「${ctrl.deleteTarget.label}」？`) : ""}
        detail={
          en
            ? "This removes the channel's settings and API key permanently. Cached translations stay."
            : "删除后这个渠道的设置和 Key 都会清掉，不可恢复；它的缓存译文保留。"
        }
        confirmLabel={en ? "Delete" : "删除"}
        target={ctrl.deleteTarget?.label}
        recoverable={false}
        busy={ctrl.deleting}
        onConfirm={() => void ctrl.confirmDelete()}
        onCancel={() => {
          if (!ctrl.deleting) ctrl.setDeleteTarget(null);
        }}
        lang={lang}
      />
    </section>
  );
}
