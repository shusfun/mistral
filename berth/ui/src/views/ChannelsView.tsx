import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ExtAnchoredMenu,
  ExtBanner,
  ExtButton,
  ExtConfirmDialog,
  ExtDataTable,
  ExtEmptyState,
  ExtIconButton,
  ExtSkeletonPanel,
  ExtStatusBadge,
  ExtSwitch,
  ExtToolbar,
  ExtToolbarDivider,
  extMenuAnchor,
  type ExtAnchoredMenuItem,
  type ExtBannerError,
  type ExtDataTableColumn,
  type ExtDataTableSort,
  type ExtIconButtonEvent,
  type ExtMenuAnchorEventLike,
  type ExtMenuAnchorPoint,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import {
  isServiceOfflineError,
  parseOptionalFloat,
  parsePositiveInt,
  routeTone,
  statusLabel,
  toBannerError,
  type NotifyToast,
} from "../helpers";
import type { TranslateFn } from "../i18n";
import type { ChannelView, ChannelsResponse } from "../types";
import {
  ChannelsEditorDialog,
  channelFormFromView,
  emptyChannelForm,
  type ChannelFormState,
} from "./ChannelsEditorDialog";

export interface ChannelsViewProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly serviceOffline?: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onToast?: NotifyToast;
}

function isMenuAnchorEvent(event: unknown): event is ExtMenuAnchorEventLike {
  if (!event || typeof event !== "object" || !("currentTarget" in event)) return false;
  const target = event.currentTarget;
  return Boolean(
    target &&
      typeof target === "object" &&
      "getBoundingClientRect" in target &&
      typeof target.getBoundingClientRect === "function",
  );
}

export function ChannelsView({ api, t, serviceOffline = false, onRefresh, onToast }: ChannelsViewProps): ReactNode {
  const [data, setData] = useState<ChannelsResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [editor, setEditor] = useState<ChannelFormState | null>(null);
  const [editorError, setEditorError] = useState<ExtBannerError | null>(null);
  const [probedModels, setProbedModels] = useState<string[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<ChannelView | null>(null);
  const [deleteError, setDeleteError] = useState<ExtBannerError | null>(null);
  const [rowMenu, setRowMenu] = useState<{ channel: ChannelView; anchor: ExtMenuAnchorPoint } | null>(null);
  const [sort, setSort] = useState<ExtDataTableSort>({ key: "order", dir: "asc" });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.channelsList();
      setData(res);
    } catch (err) {
      if (!(serviceOffline && isServiceOfflineError(err))) {
        setBanner(toBannerError(err, t));
      }
    } finally {
      setLoading(false);
    }
  }, [api, serviceOffline, t]);

  useEffect(() => {
    if (serviceOffline) return;
    void load();
  }, [load, serviceOffline]);

  const orderedChannels = useMemo(() => {
    const channels = data?.channels ?? [];
    const byId = new Map(channels.map((c) => [c.id, c]));
    const seen = new Set<string>();
    const out: ChannelView[] = [];
    for (const id of data?.route_order ?? []) {
      const ch = byId.get(id);
      if (ch) {
        out.push(ch);
        seen.add(id);
      }
    }
    for (const ch of channels) {
      if (!seen.has(ch.id)) out.push(ch);
    }
    return out;
  }, [data]);

  const priorityMap = useMemo(() => {
    const map = new Map<string, number>();
    orderedChannels.forEach((ch, index) => {
      map.set(ch.id, index);
    });
    return map;
  }, [orderedChannels]);

  const openCreate = useCallback(() => {
    setEditorError(null);
    setProbedModels([]);
    setEditor(emptyChannelForm());
  }, []);

  const openEdit = useCallback((ch: ChannelView) => {
    setEditorError(null);
    setProbedModels([]);
    setEditor(channelFormFromView(ch));
  }, []);

  const closeEditor = useCallback(() => {
    setEditor(null);
    setEditorError(null);
    setProbedModels([]);
  }, []);

  const moveChannel = useCallback(async (id: string, delta: -1 | 1) => {
    if (!data) return;
    const ids = orderedChannels.map((c) => c.id);
    const idx = ids.indexOf(id);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= ids.length) return;
    const swapped = [...ids];
    const current = swapped[idx];
    const target = swapped[nextIdx];
    if (!current || !target) return;
    swapped[idx] = target;
    swapped[nextIdx] = current;
    setBusyId(id);
    setBanner(null);
    try {
      await api.channelsOrder(swapped, data.cold_start_fastlane);
      onToast?.(t("channels.orderSaved"), "ok");
      await load();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusyId(null);
    }
  }, [api, data, load, onRefresh, onToast, orderedChannels, t]);

  const toggleFastlane = async () => {
    if (!data) return;
    setBusyId("fastlane");
    setBanner(null);
    try {
      await api.channelsOrder(data.route_order, !data.cold_start_fastlane);
      onToast?.(t("channels.orderSaved"), "ok");
      await load();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusyId(null);
    }
  };

  const testChannel = useCallback(async (ch: ChannelView) => {
    setBusyId(`test:${ch.id}`);
    setBanner(null);
    try {
      const res = await api.channelsTest({ id: ch.id });
      if (res.ok) {
        onToast?.(
          t("channels.testOk", { protocol: res.protocol ?? ch.protocol ?? "auto", ms: res.latency_ms }),
          "ok",
        );
      } else {
        setBanner({ kind: "business", message: t("channels.testFail", { error: res.error || "failed" }) });
      }
      await load();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusyId(null);
    }
  }, [api, load, onToast, t]);

  const probeDraftModels = async () => {
    if (!editor) return;
    setBusyId("probe");
    setEditorError(null);
    try {
      const payload = editor.id
        ? {
            id: editor.id,
            overrides: {
              kind: editor.kind,
              protocol: editor.protocol,
              base_url: editor.baseUrl.trim() || undefined,
              api_key: editor.apiKey.trim() || undefined,
            },
          }
        : {
            draft: {
              kind: editor.kind,
              protocol: editor.protocol,
              base_url: editor.baseUrl.trim(),
              api_key: editor.apiKey.trim(),
              model: editor.model.trim() || undefined,
            },
          };
      const res = await api.channelsProbeModels(payload);
      const items = (res.models?.items ?? []).map((m) => m.id);
      setProbedModels(items);
      if (!editor.model && items[0]) {
        setEditor({ ...editor, model: items[0] });
      }
      onToast?.(t("channels.probeOk", { count: items.length }), items.length > 0 ? "ok" : "info");
    } catch (err) {
      setEditorError(toBannerError(err, t));
    } finally {
      setBusyId(null);
    }
  };

  const saveEditor = async () => {
    if (!editor) return;
    const temp = parseOptionalFloat(editor.temperature);
    const maxTokens = parsePositiveInt(editor.maxTokens) ?? 4096;
    setBusyId("save");
    setEditorError(null);
    try {
      await api.channelsSave({
        id: editor.id,
        label: editor.label.trim(),
        kind: editor.kind,
        protocol: editor.protocol,
        base_url: editor.baseUrl.trim(),
        api_key: editor.apiKey.trim() ? editor.apiKey.trim() : undefined,
        model: editor.model.trim(),
        enabled: editor.enabled,
        params: {
          temperature: temp ?? 0,
          temperature_set: temp !== null,
          max_tokens: maxTokens,
          disable_thinking: editor.disableThinking,
        },
      });
      onToast?.(t("common.saved"), "ok");
      closeEditor();
      await load();
      await onRefresh();
    } catch (err) {
      setEditorError(toBannerError(err, t));
    } finally {
      setBusyId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setBusyId("delete");
    setDeleteError(null);
    try {
      await api.channelsDelete(deleteTarget.id);
      onToast?.(t("channels.deleted"), "ok");
      setDeleteTarget(null);
      await load();
      await onRefresh();
    } catch (err) {
      setDeleteError(toBannerError(err, t));
    } finally {
      setBusyId(null);
    }
  };

  const buildRowMenuItems = useCallback((ch: ChannelView): ExtAnchoredMenuItem[] => {
    const idx = priorityMap.get(ch.id) ?? -1;
    const isFirst = idx <= 0;
    const isLast = idx < 0 || idx >= orderedChannels.length - 1;
    const busy = busyId !== null;
    return [
      {
        label: t("channels.moveUp"),
        disabled: busy || isFirst,
        disabledReason: isFirst ? t("channels.moveUpDisabled") : t("common.loading"),
        action: () => void moveChannel(ch.id, -1),
      },
      {
        label: t("channels.moveDown"),
        disabled: busy || isLast,
        disabledReason: isLast ? t("channels.moveDownDisabled") : t("common.loading"),
        action: () => void moveChannel(ch.id, 1),
      },
      {
        label: t("common.delete"),
        icon: "trash",
        danger: true,
        dividerBefore: true,
        disabled: busy,
        disabledReason: t("common.loading"),
        action: () => {
          setDeleteError(null);
          setDeleteTarget(ch);
        },
      },
    ];
  }, [busyId, moveChannel, orderedChannels.length, priorityMap, t]);

  const openRowMenu = useCallback((ch: ChannelView, event?: ExtIconButtonEvent) => {
    event?.stopPropagation?.();
    if (!isMenuAnchorEvent(event)) return;
    setRowMenu({ channel: ch, anchor: extMenuAnchor(event, "end") });
  }, []);

  const columns: ExtDataTableColumn<ChannelView>[] = useMemo(() => [
    {
      key: "order",
      header: t("channels.col.priority"),
      width: "minmax(0, 8fr)",
      mono: true,
      sortValue: (c) => priorityMap.get(c.id) ?? Number.MAX_SAFE_INTEGER,
      render: (c) => String((priorityMap.get(c.id) ?? -1) + 1),
    },
    {
      key: "label",
      header: t("channels.col.label"),
      width: "minmax(0, 20fr)",
      sortValue: (c) => c.label || c.id,
      render: (c) => c.label || c.id,
    },
    {
      key: "kind",
      header: t("channels.col.kind"),
      width: "minmax(0, 16fr)",
      mono: true,
      sortValue: (c) => `${c.kind}/${c.protocol ?? "auto"}`,
      render: (c) => `${c.kind}/${c.protocol ?? "auto"}`,
    },
    {
      key: "model",
      header: t("channels.col.model"),
      width: "minmax(0, 22fr)",
      mono: true,
      sortValue: (c) => c.model || "",
      render: (c) => c.model || t("common.none"),
    },
    {
      key: "key",
      header: t("channels.col.key"),
      width: "minmax(0, 12fr)",
      sortValue: (c) => (c.has_key ? 1 : 0),
      render: (c) => (
        <ExtStatusBadge
          tone={c.has_key ? "ok" : "warn"}
          label={c.has_key ? t("channels.keySet") : t("channels.keyUnset")}
        />
      ),
    },
    {
      key: "health",
      header: t("channels.col.health"),
      width: "minmax(0, 22fr)",
      sortValue: (c) => (c.enabled ? (data?.health?.[c.id]?.state ?? "ok") : "disabled"),
      render: (c) => {
        const state = c.enabled ? (data?.health?.[c.id]?.state ?? "ok") : "disabled";
        return <ExtStatusBadge tone={routeTone(state)} label={statusLabel(state, t)} />;
      },
    },
  ], [data?.health, priorityMap, t]);

  return (
    <div className="ms-stack">
      <div className="ms-stack-sm">
        <div className="ms-header">
          <div>
            <h2 className="ms-title">{t("channels.title")}</h2>
            <p className="ms-subtitle">{t("channels.subtitle")}</p>
          </div>
          <ExtButton
            icon="refresh"
            variant="secondary"
            size="sm"
            busy={loading}
            disabled={serviceOffline}
            disabledReason={t("banner.serviceDown")}
            onClick={() => void load()}
          >
            {t("common.refresh")}
          </ExtButton>
        </div>
        <ExtToolbar ariaLabel={t("channels.title")}>
          <ExtButton
            icon="plus"
            variant="primary"
            size="sm"
            disabled={serviceOffline}
            disabledReason={t("banner.serviceDown")}
            onClick={openCreate}
          >
            {t("channels.add")}
          </ExtButton>
          <ExtToolbarDivider />
          <div className="ms-field-inline">
            <span className="ms-field-label">{t("channels.fastlane")}</span>
            <ExtSwitch
              checked={Boolean(data?.cold_start_fastlane)}
              disabled={serviceOffline || !data || (busyId !== null && busyId !== "fastlane")}
              disabledReason={serviceOffline ? t("banner.serviceDown") : t("common.loading")}
              label={t("channels.fastlane")}
              onChange={() => void toggleFastlane()}
            />
          </div>
        </ExtToolbar>
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />

      <div className="ms-card">
        {loading && data === null ? (
          <ExtSkeletonPanel variant="table" rows={4} />
        ) : (
          <div className="ms-table-wrap">
            <ExtDataTable
              columns={columns}
              rows={orderedChannels}
              getRowId={(c) => c.id}
              getRowActionLabel={(c) => c.label || c.id}
              sort={sort}
              onSortChange={setSort}
              loading={loading}
              hideHeaderWhenEmpty
              rowActionLayout="iconPair"
              rowActionsReveal="hover"
              contextMenu={(rows) => (rows.length === 1 && rows[0] ? buildRowMenuItems(rows[0]) : [])}
              empty={<ExtEmptyState icon="layers" summary={t("common.empty")} />}
              rowActions={(c) => (
                <>
                  <ExtIconButton
                    icon="play"
                    label={t("channels.test")}
                    busy={busyId === `test:${c.id}`}
                    disabled={busyId !== null && busyId !== `test:${c.id}`}
                    onClick={() => void testChannel(c)}
                  />
                  <ExtIconButton
                    icon="edit"
                    label={t("common.edit")}
                    disabled={busyId !== null}
                    onClick={() => openEdit(c)}
                  />
                  <ExtIconButton
                    icon="more"
                    label={t("common.moreActions")}
                    hasPopup="menu"
                    expanded={rowMenu?.channel.id === c.id}
                    onClick={(event) => openRowMenu(c, event)}
                  />
                </>
              )}
            />
          </div>
        )}
      </div>

      {rowMenu ? (
        <ExtAnchoredMenu
          anchor={rowMenu.anchor}
          label={t("common.moreActions")}
          heading={rowMenu.channel.label || rowMenu.channel.id}
          items={buildRowMenuItems(rowMenu.channel)}
          onClose={() => setRowMenu(null)}
        />
      ) : null}

      <ChannelsEditorDialog
        t={t}
        editor={editor}
        probedModels={probedModels}
        saving={busyId === "save"}
        probing={busyId === "probe"}
        error={editorError}
        onChange={setEditor}
        onProbe={() => void probeDraftModels()}
        onSubmit={() => void saveEditor()}
        onClose={closeEditor}
      />

      <ExtConfirmDialog
        open={deleteTarget !== null}
        title={t("channels.deleteTitle")}
        consequence={deleteTarget ? t("channels.deleteBody", { label: deleteTarget.label || deleteTarget.id }) : ""}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        danger
        busy={busyId === "delete"}
        error={deleteError}
        onConfirm={() => void confirmDelete()}
        onCancel={() => {
          setDeleteError(null);
          setDeleteTarget(null);
        }}
      />
    </div>
  );
}
