import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtConfirmDialog,
  ExtDataTable,
  ExtDecisionCard,
  ExtEmptyState,
  ExtQuoteCard,
  ExtSelect,
  ExtStatusBadge,
  ExtTextArea,
  type ExtBannerError,
  type ExtDataTableColumn,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import { CHANNEL_KINDS, CHANNEL_PROTOCOLS } from "../contract.gen";
import {
  isServiceOfflineError,
  parseOptionalFloat,
  parsePositiveInt,
  routeTone,
  toBannerError,
  toSuccessBanner,
  type NotifyToast,
} from "../helpers";
import type { TranslateFn } from "../i18n";
import type { ChannelKind, ChannelProtocol, ChannelView, ChannelsResponse } from "../types";

export interface ChannelsViewProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly serviceOffline?: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onToast?: NotifyToast;
}

interface ChannelFormState {
  id?: string;
  label: string;
  kind: ChannelKind;
  protocol: ChannelProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: string;
  temperature: string;
  enabled: boolean;
  disableThinking: boolean;
}

function emptyForm(): ChannelFormState {
  return {
    label: "",
    kind: "llm",
    protocol: "auto",
    baseUrl: "",
    apiKey: "",
    model: "",
    maxTokens: "4096",
    temperature: "",
    enabled: true,
    disableThinking: true,
  };
}

function formFromChannel(ch: ChannelView): ChannelFormState {
  return {
    id: ch.id,
    label: ch.label,
    kind: ch.kind,
    protocol: ch.protocol ?? "auto",
    baseUrl: ch.base_url,
    apiKey: "",
    model: ch.model ?? "",
    maxTokens: String(ch.params?.max_tokens ?? 4096),
    temperature: ch.params?.temperature_set ? String(ch.params.temperature) : "",
    enabled: ch.enabled,
    disableThinking: ch.params?.disable_thinking ?? true,
  };
}

export function ChannelsView({ api, t, serviceOffline = false, onRefresh }: ChannelsViewProps): ReactNode {
  const [data, setData] = useState<ChannelsResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [editor, setEditor] = useState<ChannelFormState | null>(null);
  const [probedModels, setProbedModels] = useState<string[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<ChannelView | null>(null);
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

  const moveChannel = async (id: string, delta: -1 | 1) => {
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
      setBanner(toSuccessBanner(t("channels.orderSaved")));
      await load();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusyId(null);
    }
  };

  const toggleFastlane = async () => {
    if (!data) return;
    setBusyId("fastlane");
    setBanner(null);
    try {
      await api.channelsOrder(data.route_order, !data.cold_start_fastlane);
      setBanner(toSuccessBanner(t("channels.orderSaved")));
      await load();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusyId(null);
    }
  };

  const testChannel = async (ch: ChannelView) => {
    setBusyId(`test:${ch.id}`);
    setBanner(null);
    try {
      const res = await api.channelsTest({ id: ch.id });
      if (res.ok) {
        setBanner(
          toSuccessBanner(
            t("channels.testOk", { protocol: res.protocol ?? ch.protocol ?? "auto", ms: res.latency_ms }),
          ),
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
  };

  const probeDraftModels = async () => {
    if (!editor) return;
    setBusyId("probe");
    setBanner(null);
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
      setBanner(toSuccessBanner(t("channels.probeOk", { count: items.length })));
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusyId(null);
    }
  };

  const saveEditor = async () => {
    if (!editor) return;
    const temp = parseOptionalFloat(editor.temperature);
    const maxTokens = parsePositiveInt(editor.maxTokens) ?? 4096;
    setBusyId("save");
    setBanner(null);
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
      setBanner(toSuccessBanner(t("common.saved")));
      setEditor(null);
      setProbedModels([]);
      await load();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusyId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setBusyId("delete");
    setBanner(null);
    try {
      await api.channelsDelete(deleteTarget.id);
      setBanner(toSuccessBanner(t("channels.deleted")));
      setDeleteTarget(null);
      await load();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusyId(null);
    }
  };

  const columns: ExtDataTableColumn<ChannelView>[] = useMemo(() => [
    {
      key: "order",
      header: t("channels.col.priority"),
      width: "minmax(0, 8fr)",
      mono: true,
      render: (c) => String(orderedChannels.findIndex((x) => x.id === c.id) + 1),
    },
    { key: "label", header: t("channels.col.label"), width: "minmax(0, 20fr)", render: (c) => c.label || c.id },
    {
      key: "kind",
      header: t("channels.col.kind"),
      width: "minmax(0, 16fr)",
      mono: true,
      render: (c) => `${c.kind}/${c.protocol ?? "auto"}`,
    },
    { key: "model", header: t("channels.col.model"), width: "minmax(0, 22fr)", mono: true, render: (c) => c.model || t("common.none") },
    {
      key: "key",
      header: t("channels.col.key"),
      width: "minmax(0, 12fr)",
      render: (c) => <ExtStatusBadge tone={c.has_key ? "ok" : "warn"} label={c.has_key ? t("channels.keySet") : t("channels.keyUnset")} />,
    },
    {
      key: "health",
      header: t("channels.col.health"),
      width: "minmax(0, 22fr)",
      render: (c) => {
        const state = c.enabled ? (data?.health?.[c.id]?.state ?? "ok") : "disabled";
        return <ExtStatusBadge tone={routeTone(state)} label={state} />;
      },
    },
  ], [data?.health, orderedChannels, t]);

  return (
    <div className="ms-stack">
      <div className="ms-header">
        <div>
          <h2 className="ms-title">{t("channels.title")}</h2>
          <p className="ms-subtitle">{t("channels.subtitle")}</p>
        </div>
        <div className="ms-row">
          <ExtButton
            variant="secondary"
            busy={busyId === "fastlane"}
            onClick={() => void toggleFastlane()}
          >
            {data?.cold_start_fastlane ? t("channels.fastlaneOn") : t("channels.fastlaneOff")}
          </ExtButton>
          <ExtButton
            icon="plus"
            variant="primary"
            onClick={() => {
              setEditor(emptyForm());
              setProbedModels([]);
            }}
          >
            {t("channels.add")}
          </ExtButton>
          <ExtButton icon="refresh" variant="secondary" onClick={() => void load()}>
            {t("common.refresh")}
          </ExtButton>
        </div>
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />

      {editor ? (
        <ExtQuoteCard
          title={
            editor.id
              ? t("channels.editorTitleEdit", { label: editor.label || editor.id })
              : t("channels.editorTitleNew")
          }
          actions={
            <ExtButton icon="close" variant="ghost" onClick={() => setEditor(null)}>
              {t("common.close")}
            </ExtButton>
          }
        >
          <div className="ms-stack">
            <div className="ms-row">
              <div className="ms-field">
                <span className="ms-field-label">{t("channels.field.label")}</span>
                <ExtTextArea
                  rows={1}
                  value={editor.label}
                  onChange={(e) => setEditor({ ...editor, label: e.target.value })}
                  aria-label={t("channels.field.label")}
                />
              </div>
              <div className="ms-field">
                <span className="ms-field-label">{t("channels.field.kind")}</span>
                <ExtSelect<ChannelKind>
                  label={t("channels.field.kind")}
                  value={editor.kind}
                  options={CHANNEL_KINDS.map((kind) => ({
                    value: kind,
                    label: kind === "llm" ? "LLM" : "DeepL",
                  }))}
                  onChange={(next) => setEditor({ ...editor, kind: next })}
                />
              </div>
              <div className="ms-field">
                <span className="ms-field-label">{t("channels.field.protocol")}</span>
                <ExtSelect<ChannelProtocol>
                  label={t("channels.field.protocol")}
                  value={editor.protocol}
                  options={CHANNEL_PROTOCOLS.map((protocol) => ({
                    value: protocol,
                    label: protocol === "auto" ? t("lang.auto") : protocol,
                  }))}
                  onChange={(next) => setEditor({ ...editor, protocol: next })}
                />
              </div>
            </div>

            <div className="ms-row">
              <div className="ms-field">
                <span className="ms-field-label">{t("channels.field.baseUrl")}</span>
                <ExtTextArea
                  rows={1}
                  value={editor.baseUrl}
                  onChange={(e) => setEditor({ ...editor, baseUrl: e.target.value })}
                  aria-label={t("channels.field.baseUrl")}
                />
              </div>
              <div className="ms-field">
                <span className="ms-field-label">{t("channels.field.apiKey")}</span>
                <ExtTextArea
                  rows={1}
                  className="ms-secret-input"
                  spellCheck={false}
                  value={editor.apiKey}
                  onChange={(e) => setEditor({ ...editor, apiKey: e.target.value })}
                  aria-label={t("channels.field.apiKey")}
                />
              </div>
            </div>

            <div className="ms-row">
              <div className="ms-field">
                <span className="ms-field-label">{t("channels.field.model")}</span>
                <ExtTextArea
                  rows={1}
                  value={editor.model}
                  onChange={(e) => setEditor({ ...editor, model: e.target.value })}
                  aria-label={t("channels.field.model")}
                />
              </div>
              {probedModels.length > 0 ? (
                <div className="ms-field">
                  <span className="ms-field-label">{t("channels.probe")}</span>
                  <ExtSelect
                    label={t("channels.probe")}
                    value={probedModels.includes(editor.model) ? editor.model : (probedModels[0] ?? "")}
                    options={probedModels.map((m) => ({ value: m, label: m }))}
                    onChange={(next) => setEditor({ ...editor, model: next })}
                  />
                </div>
              ) : null}
              <div className="ms-field">
                <span className="ms-field-label">{t("channels.field.maxTokens")}</span>
                <ExtTextArea
                  rows={1}
                  value={editor.maxTokens}
                  onChange={(e) => setEditor({ ...editor, maxTokens: e.target.value })}
                  aria-label={t("channels.field.maxTokens")}
                />
              </div>
              <div className="ms-field">
                <span className="ms-field-label">{t("channels.field.temperature")}</span>
                <ExtTextArea
                  rows={1}
                  value={editor.temperature}
                  onChange={(e) => setEditor({ ...editor, temperature: e.target.value })}
                  aria-label={t("channels.field.temperature")}
                />
              </div>
            </div>

            <div className="ms-grid-2">
              <ExtDecisionCard
                density="row"
                title={t("channels.field.enabled")}
                checked={editor.enabled}
                onCheckedChange={(checked) => setEditor({ ...editor, enabled: checked })}
              />
              <ExtDecisionCard
                density="row"
                title={t("channels.field.disableThinking")}
                checked={editor.disableThinking}
                onCheckedChange={(checked) => setEditor({ ...editor, disableThinking: checked })}
              />
            </div>

            <div className="ms-row">
              <ExtButton variant="primary" busy={busyId === "save"} onClick={() => void saveEditor()}>
                {t("common.save")}
              </ExtButton>
              <ExtButton variant="secondary" busy={busyId === "probe"} onClick={() => void probeDraftModels()}>
                {t("channels.probe")}
              </ExtButton>
              <ExtButton variant="ghost" onClick={() => setEditor(null)}>
                {t("common.cancel")}
              </ExtButton>
            </div>
          </div>
        </ExtQuoteCard>
      ) : null}

      <div className="ms-card">
        <div className="ms-table-wrap">
          <ExtDataTable
            columns={columns}
            rows={orderedChannels}
            getRowId={(c) => c.id}
            loading={loading}
            empty={<ExtEmptyState summary={t("common.empty")} />}
            rowActions={(c) => (
              <div className="ms-row">
                <ExtButton variant="ghost" busy={busyId === `test:${c.id}`} onClick={() => void testChannel(c)}>
                  {t("channels.test")}
                </ExtButton>
                <ExtButton variant="ghost" onClick={() => { setEditor(formFromChannel(c)); setProbedModels([]); }}>
                  {t("common.edit")}
                </ExtButton>
                <ExtButton variant="ghost" onClick={() => void moveChannel(c.id, -1)}>
                  {t("channels.moveUp")}
                </ExtButton>
                <ExtButton variant="ghost" onClick={() => void moveChannel(c.id, 1)}>
                  {t("channels.moveDown")}
                </ExtButton>
                <ExtButton variant="danger" onClick={() => setDeleteTarget(c)}>
                  {t("common.delete")}
                </ExtButton>
              </div>
            )}
          />
        </div>
      </div>

      <ExtConfirmDialog
        open={deleteTarget !== null}
        title={t("channels.deleteTitle")}
        consequence={deleteTarget ? t("channels.deleteBody", { label: deleteTarget.label || deleteTarget.id }) : ""}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        danger
        busy={busyId === "delete"}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}
