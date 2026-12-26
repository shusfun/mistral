import { useEffect, useState } from "preact/hooks";
import {
  Button,
  CopyButton,
  FeedbackBanner,
  TextInput,
  runTracked,
  useFeedbackStore,
} from "@shared/design-system";
import {
  formatAbsolute,
  formatRelative,
  formatRelativeTitle,
} from "@shared/design-system/format";
import { api } from "../../api";
import type { ClientEventView, ClientView } from "../../llm-types";
import { pairingSignerStatusLabel } from "../../pairing-copy";
import { Drawer } from "../../ui/overlays";
import { SavedHint, useSavedHint } from "../../ui/saved-hint";
import { StatusText } from "../../ui/status-text";
import {
  formatIdleExpiry,
  getAuthorizedProgramNotice,
  getClientDisplayName,
  getClientStatusPresentation,
  humanizeClientEventKind,
  humanizeEndReason,
  humanizeEventDetail,
  humanizeScopes,
} from "./model";

export function ClientDetailDrawer({
  client,
  en,
  hidden = false,
  onClose,
  onUpdated,
  onRequestRevoke,
}: {
  client: ClientView | null;
  en: boolean;
  hidden?: boolean;
  onClose: () => void;
  onUpdated: (next: ClientView) => Promise<void> | void;
  onRequestRevoke: (client: ClientView) => void;
}) {
  const lang = en ? "en" : "zh-CN";
  const store = useFeedbackStore();
  const [savedToken, markSaved] = useSavedHint();
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [events, setEvents] = useState<ClientEventView[]>([]);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState(false);

  const clientId = client?.id ?? "";
  const currentName = client ? getClientDisplayName(client, en) : "";
  const dirty = Boolean(client && editingName && nameDraft.trim() !== (client.display_name || client.label || "").trim());

  useEffect(() => {
    setEditingName(false);
    setNameDraft(client?.display_name || client?.label || "");
  }, [clientId]);

  useEffect(() => {
    if (!clientId || hidden) return;
    let alive = true;
    setEventsLoading(true);
    setEventsError(false);
    api<{ events: ClientEventView[] }>("/api/v1/clients/events?limit=100", undefined, { silent: true })
      .then((res) => {
        if (!alive) return;
        const list = (res.events || []).filter((ev) => ev.grant_id === clientId);
        setEvents(list);
      })
      .catch(() => {
        if (!alive) return;
        setEventsError(true);
        setEvents([]);
      })
      .finally(() => {
        if (alive) setEventsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [clientId, hidden, client?.status, client?.reauthorize_count, client?.expires_policy, client?.display_name]);

  const handleSaveName = () => {
    if (!client) return;
    const trimmed = nameDraft.trim();
    return runTracked({ key: `conn:rename:${client.id}`, scope: "conn-detail", lang }, async () => {
      const updated = await api<ClientView>(
        `/api/v1/clients/${encodeURIComponent(client.id)}`,
        { display_name: trimmed },
        { method: "PATCH" },
      );
      setEditingName(false);
      markSaved();
      await onUpdated(updated);
    });
  };

  const handleToggleExpiry = () => {
    if (!client) return;
    const nextPolicy = client.expires_policy === "never" ? "idle:90d" : "never";
    return runTracked({ key: `conn:policy:${client.id}`, scope: "conn-detail", lang }, async () => {
      const updated = await api<ClientView>(
        `/api/v1/clients/${encodeURIComponent(client.id)}`,
        { expires_policy: nextPolicy },
        { method: "PATCH" },
      );
      markSaved();
      await onUpdated(updated);
    });
  };

  const statusPres = client ? getClientStatusPresentation(client, en) : null;
  const programNotice = client ? getAuthorizedProgramNotice(client, en) : null;
  const hasApprovedExe = Boolean(client?.approved_exe?.trim());
  const signerStatus =
    client && hasApprovedExe
      ? pairingSignerStatusLabel(client.approved_signer, client.approved_signer_valid, en)
      : null;
  const scopes = client ? humanizeScopes(client.scopes, en) : [];
  const isActive = client?.status === "active";

  return (
    <Drawer
      open={Boolean(client)}
      hidden={hidden}
      title={currentName || (en ? "Client details" : "客户端详情")}
      description={
        client
          ? client.client_type === "t3_powertools"
            ? "T3 PowerTools"
            : en
              ? "Browser extension"
              : "浏览器扩展"
          : undefined
      }
      dirty={dirty}
      lang={lang}
      onClose={() => {
        setEditingName(false);
        onClose();
      }}
      footer={(requestCancel) =>
        client ? (
          <div class="conn-drawer-footer">
            <div class="conn-drawer-footer-left">
              {isActive ? (
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() => onRequestRevoke(client)}
                >
                  {en ? "Revoke" : "撤销"}
                </Button>
              ) : null}
              <SavedHint token={savedToken} lang={lang} />
            </div>
            <div class="conn-drawer-footer-actions">
              {isActive ? (
                <Button
                  size="sm"
                  variant="secondary"
                  busy={store.isBusy(`conn:policy:${client.id}`)}
                  onClick={() => void handleToggleExpiry()}
                >
                  {client.expires_policy === "never"
                    ? en
                      ? "Restore idle expiry"
                      : "恢复闲置失效"
                    : en
                      ? "Never expire"
                      : "改为永不过期"}
                </Button>
              ) : null}
              <Button size="sm" variant="secondary" onClick={requestCancel}>
                {en ? "Close" : "关闭"}
              </Button>
            </div>
          </div>
        ) : null
      }
    >
      {client ? (
        <div class="conn-detail">
          <FeedbackBanner scope="conn-detail" lang={lang} inline />

          <section class="conn-detail-section">
            <div class="conn-detail-head">
              <h3>{en ? "Display name" : "显示名"}</h3>
              {!editingName ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setNameDraft(client.display_name || client.label || "");
                    setEditingName(true);
                  }}
                >
                  {en ? "Rename" : "改名"}
                </Button>
              ) : null}
            </div>
            {editingName ? (
              <div class="conn-rename-row">
                <TextInput
                  label={en ? "Display name" : "显示名"}
                  value={nameDraft}
                  placeholder={client.label || ""}
                  onValueInput={(v) => setNameDraft(v)}
                />
                <div class="conn-rename-actions">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setEditingName(false);
                      setNameDraft(client.display_name || client.label || "");
                    }}
                  >
                    {en ? "Cancel" : "取消"}
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    busy={store.isBusy(`conn:rename:${client.id}`)}
                    onClick={() => void handleSaveName()}
                  >
                    {en ? "Save" : "保存"}
                  </Button>
                </div>
              </div>
            ) : (
              <div class="conn-detail-value">{currentName}</div>
            )}
          </section>

          <section class="conn-detail-section">
            <h3>{en ? "Status & expiry" : "状态与失效"}</h3>
            <dl class="conn-kv">
              <dt>{en ? "Status" : "状态"}</dt>
              <dd>
                {statusPres ? (
                  <StatusText state={statusPres.state} label={statusPres.label} title={statusPres.title} lang={lang} />
                ) : null}
              </dd>
              {isActive ? (
                <>
                  <dt>{en ? "Idle expiry" : "闲置失效"}</dt>
                  <dd>{formatIdleExpiry(client, en)}</dd>
                </>
              ) : (
                <>
                  <dt>{en ? "Ended at" : "失效时间"}</dt>
                  <dd>{client.ended_at ? formatAbsolute(client.ended_at, lang) : en ? "Unknown" : "未知"}</dd>
                  <dt>{en ? "End reason" : "失效原因"}</dt>
                  <dd>{humanizeEndReason(client.end_reason, en)}</dd>
                </>
              )}
              <dt>{en ? "Version" : "版本"}</dt>
              <dd class="ui-mono">{client.client_version ? `v${client.client_version.replace(/^[vV]/, "")}` : en ? "Unknown" : "未知"}</dd>
            </dl>
          </section>

          <section class="conn-detail-section">
            <h3>{en ? "Authorized program" : "授权给的程序"}</h3>
            {programNotice ? (
              <p class="conn-detail-notice ui-muted">{programNotice}</p>
            ) : (
              <dl class="conn-kv">
                <dt>{en ? "Executable" : "程序路径"}</dt>
                <dd class="ui-mono conn-break">{client.approved_exe}</dd>
                <dt>{en ? "Signer" : "签名者"}</dt>
                <dd class="conn-signer-cell">
                  <span>{client.approved_signer || (en ? "Unknown" : "未知")}</span>
                  {signerStatus ? (
                    <StatusText state={signerStatus.state} label={signerStatus.text} lang={lang} />
                  ) : null}
                </dd>
                <dt>{en ? "Started by" : "启动者"}</dt>
                <dd class="ui-mono conn-break">{client.approved_parent || (en ? "Unknown" : "未知")}</dd>
              </dl>
            )}
          </section>

          <section class="conn-detail-section">
            <h3>{en ? "Usage & authorization history" : "使用与授权信息"}</h3>
            <dl class="conn-kv">
              <dt>{en ? "Last used" : "最近使用"}</dt>
              <dd>
                {client.last_used_at ? (
                  <span title={formatRelativeTitle(client.last_used_at, lang)}>
                    {formatRelative(client.last_used_at, lang)}
                  </span>
                ) : en ? (
                  "Never"
                ) : (
                  "从未使用"
                )}
                {client.last_used_exe ? (
                  <div class="ui-muted ui-mono conn-break">{client.last_used_exe}</div>
                ) : null}
              </dd>
              <dt>{en ? "First authorized" : "首次授权"}</dt>
              <dd>
                {client.first_authorized_at
                  ? formatAbsolute(client.first_authorized_at, lang)
                  : en
                    ? "Unknown"
                    : "未知"}
              </dd>
              <dt>{en ? "Last reauthorized" : "最近重新授权"}</dt>
              <dd>
                {client.last_reauthorized_at
                  ? formatAbsolute(client.last_reauthorized_at, lang)
                  : en
                    ? "Never"
                    : "从未"}
              </dd>
              <dt>{en ? "Reauthorize count" : "重新授权次数"}</dt>
              <dd class="ui-num">{client.reauthorize_count}</dd>
              <dt>{en ? "Client ID" : "客户端 ID"}</dt>
              <dd class="conn-copy-inline">
                <span
                  class="ui-mono conn-copy-value"
                  title={client.client_id || undefined}
                >
                  {client.client_id || (en ? "Unknown" : "未知")}
                </span>
                {client.client_id ? (
                  <CopyButton text={client.client_id} size="sm" variant="ghost" lang={lang} />
                ) : null}
              </dd>
              <dt>{en ? "Credential" : "凭证"}</dt>
              <dd>
                <span class="ui-mono">{client.token_hint || (en ? "Unknown" : "未知")}</span>
                <div class="ui-muted conn-note">
                  {en
                    ? "Only a hash is stored; the full credential cannot be viewed."
                    : "只保存哈希，无法查看完整凭证"}
                </div>
              </dd>
            </dl>
          </section>

          <section class="conn-detail-section">
            <h3>{en ? "Permissions" : "能做什么"}</h3>
            {scopes.length > 0 ? (
              <ul class="conn-scopes">
                {scopes.map((label, i) => (
                  <li key={`${client.scopes[i]}-${i}`}>{label}</li>
                ))}
              </ul>
            ) : (
              <div class="ui-muted">{en ? "None" : "无"}</div>
            )}
          </section>

          <section class="conn-detail-section">
            <h3>{en ? "Recent events" : "最近记录"}</h3>
            {eventsLoading ? (
              <div class="ui-muted">{en ? "Loading…" : "加载中…"}</div>
            ) : eventsError ? (
              <div class="ui-muted">{en ? "Failed to load events." : "记录加载失败。"}</div>
            ) : events.length === 0 ? (
              <div class="ui-muted">{en ? "No events recorded yet." : "暂无记录。"}</div>
            ) : (
              <ul class="conn-events">
                {events.map((ev, idx) => {
                  const detailText = humanizeEventDetail(ev.detail, en);
                  return (
                    <li key={`${ev.at}-${ev.kind}-${idx}`} class="conn-event-item">
                      <span class="conn-event-kind">{humanizeClientEventKind(ev.kind, en)}</span>
                      <span class="ui-muted ui-num" title={formatRelativeTitle(ev.at, lang)}>
                        {formatRelative(ev.at, lang)}
                      </span>
                      {detailText ? <span class="conn-event-detail ui-muted">{detailText}</span> : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      ) : null}
    </Drawer>
  );
}
