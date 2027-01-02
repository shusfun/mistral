import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtConfirmDialog,
  ExtDataTable,
  ExtEmptyState,
  ExtInspectorSection,
  ExtKeyValueRow,
  ExtQuoteCard,
  ExtSegmented,
  ExtSelect,
  ExtStatusBadge,
  ExtTextArea,
  type ExtBannerError,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import {
  copyToClipboard,
  formatTimestamp,
  isServiceOfflineError,
  parseNonNegativeInt,
  routeTone,
  toBannerError,
  toSuccessBanner,
  type NotifyToast,
} from "../helpers";
import type { TranslateFn } from "../i18n";
import type { ClientEventView, ClientView, SidecarStatusResult } from "../types";

export interface ConnectionViewProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly sidecarStatus: SidecarStatusResult | null;
  readonly serviceOffline?: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onToast?: NotifyToast;
}

type ConnSubTab = "clients" | "api";
type ClientFilter = "active" | "ended" | "all";

export function ConnectionView({ api, t, sidecarStatus, serviceOffline = false, onRefresh }: ConnectionViewProps): ReactNode {
  const [subTab, setSubTab] = useState<ConnSubTab>("clients");
  const [filter, setFilter] = useState<ClientFilter>("active");
  const [clients, setClients] = useState<ClientView[]>([]);
  const [events, setEvents] = useState<ClientEventView[]>([]);
  const [idleDays, setIdleDays] = useState<string>("90");
  const [editing, setEditing] = useState<{ id: string; name: string; policy: string } | null>(null);
  const [token, setToken] = useState<string>("");
  const [tokenRevealed, setTokenRevealed] = useState<boolean>(false);
  const [revealOpen, setRevealOpen] = useState<boolean>(false);
  const [rotateOpen, setRotateOpen] = useState<boolean>(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);

  const loadClients = useCallback(async () => {
    try {
      const [cRes, eRes, pRes] = await Promise.all([
        api.clientsList(filter),
        api.clientsEvents(50),
        api.clientsPolicyGet(),
      ]);
      setClients(cRes.clients ?? []);
      setEvents(eRes.events ?? []);
      setIdleDays(String(pRes.idle_days ?? 90));
    } catch (err) {
      if (!(serviceOffline && isServiceOfflineError(err))) {
        setBanner(toBannerError(err, t));
      }
    }
  }, [api, filter, serviceOffline, t]);

  useEffect(() => {
    if (serviceOffline) return;
    if (subTab === "clients") {
      void loadClients();
    }
  }, [subTab, loadClients, serviceOffline]);

  const loadToken = useCallback(async () => {
    setBusy("token");
    try {
      const res = await api.tokenGet();
      setToken(res.token ?? "");
      setTokenRevealed(true);
      setRevealOpen(false);
    } catch (err) {
      setRevealOpen(false);
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  }, [api, t]);

  const hideToken = useCallback(() => {
    setToken("");
    setTokenRevealed(false);
  }, []);

  const savePolicy = async () => {
    const days = parseNonNegativeInt(idleDays);
    if (days === null) return;
    setBusy("policy");
    try {
      await api.clientsPolicySet(days);
      setBanner(toSuccessBanner(t("common.saved")));
      await loadClients();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const pruneClients = async () => {
    setBusy("prune");
    try {
      const res = await api.clientsPrune();
      setBanner(toSuccessBanner(t("connection.pruned", { count: res.pruned ?? 0 })));
      await loadClients();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const saveClientEdit = async () => {
    if (!editing) return;
    setBusy("edit-client");
    try {
      await api.clientUpdate(editing.id, {
        display_name: editing.name.trim() || undefined,
        expires_policy: editing.policy,
      });
      setEditing(null);
      setBanner(toSuccessBanner(t("common.saved")));
      await loadClients();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const revokeClient = async (id: string) => {
    setBusy(`revoke:${id}`);
    try {
      await api.clientDelete(id);
      setBanner(toSuccessBanner(t("common.saved")));
      await loadClients();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const rotateToken = async () => {
    setBusy("rotate");
    try {
      const res = await api.tokenRotate();
      setToken(res.token ?? "");
      setTokenRevealed(true);
      setRotateOpen(false);
      setBanner(toSuccessBanner(t("connection.tokenRotated")));
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const extDir = sidecarStatus?.extension_dir || sidecarStatus?.status?.extension?.directory || "";
  const inferUrl = sidecarStatus?.url || sidecarStatus?.status?.endpoint || "http://127.0.0.1:19820";
  const maskedToken = token ? `${token.slice(0, 8)}...${token.slice(-4)}` : "********";
  const curlExample = `curl -H "Authorization: Bearer <TOKEN>" ${inferUrl}/api/v1/status`;

  const handleCopyExample = async () => {
    if (await copyToClipboard(curlExample)) {
      setBanner(toSuccessBanner(t("common.copied")));
    }
  };

  return (
    <div className="ms-stack">
      <div className="ms-header">
        <div>
          <h2 className="ms-title">{t("connection.title")}</h2>
          <p className="ms-subtitle">{t("connection.subtitle")}</p>
        </div>
        <ExtSegmented<ConnSubTab>
          ariaLabel={t("connection.title")}
          value={subTab}
          onChange={setSubTab}
          options={[
            { value: "clients", label: t("connection.tab.clients"), count: clients.length },
            { value: "api", label: t("connection.tab.api") },
          ]}
        />
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />

      {subTab === "clients" ? (
        <div className="ms-stack">
          <div className="ms-card">
            <ExtKeyValueRow
              label={t("connection.extensionDir")}
              value={extDir || t("common.none")}
              mono
              copyValue={extDir || undefined}
            />
          </div>

          <div className="ms-row-between">
            <ExtSegmented<ClientFilter>
              ariaLabel={t("connection.tab.clients")}
              value={filter}
              onChange={setFilter}
              options={[
                { value: "active", label: t("connection.filter.active") },
                { value: "ended", label: t("connection.filter.ended") },
                { value: "all", label: t("connection.filter.all") },
              ]}
            />
            <div className="ms-row">
              <ExtButton variant="secondary" busy={busy === "prune"} onClick={() => void pruneClients()}>
                {t("connection.prune")}
              </ExtButton>
              <ExtButton icon="refresh" variant="secondary" onClick={() => void loadClients()}>
                {t("common.refresh")}
              </ExtButton>
            </div>
          </div>

          {editing ? (
            <ExtQuoteCard title={t("connection.clientDetail")}>
              <div className="ms-stack">
                <div className="ms-row">
                  <div className="ms-field">
                    <span className="ms-field-label">{t("connection.clientRename")}</span>
                    <ExtTextArea
                      rows={1}
                      value={editing.name}
                      onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                      aria-label={t("connection.clientRename")}
                    />
                  </div>
                  <div className="ms-field">
                    <span className="ms-field-label">{t("connection.clientExpiry")}</span>
                    <ExtSelect
                      label={t("connection.clientExpiry")}
                      value={editing.policy}
                      options={[
                        { value: "idle:30d", label: t("connection.expiry.idle30") },
                        { value: "idle:90d", label: t("connection.expiry.idle90") },
                        { value: "idle:180d", label: t("connection.expiry.idle180") },
                        { value: "never", label: t("connection.expiry.never") },
                      ]}
                      onChange={(next) => setEditing({ ...editing, policy: next })}
                    />
                  </div>
                </div>
                <div className="ms-row">
                  <ExtButton variant="primary" busy={busy === "edit-client"} onClick={() => void saveClientEdit()}>
                    {t("common.save")}
                  </ExtButton>
                  <ExtButton variant="ghost" onClick={() => setEditing(null)}>
                    {t("common.cancel")}
                  </ExtButton>
                </div>
              </div>
            </ExtQuoteCard>
          ) : null}

          <div className="ms-card">
            <div className="ms-table-wrap">
              <ExtDataTable
                columns={[
                  { key: "name", header: t("common.name"), width: "minmax(0, 24fr)", render: (c) => c.display_name || c.label || c.client_id },
                  { key: "type", header: t("tasks.col.kind"), width: "minmax(0, 18fr)", mono: true, render: (c) => c.client_type },
                  { key: "status", header: t("common.status"), width: "minmax(0, 16fr)", render: (c) => <ExtStatusBadge tone={routeTone(c.status)} label={c.status} /> },
                  { key: "policy", header: t("connection.clientExpiry"), width: "minmax(0, 16fr)", mono: true, render: (c) => c.expires_policy || t("common.none") },
                  { key: "last", header: t("tasks.col.updated"), width: "minmax(0, 26fr)", render: (c) => formatTimestamp(c.last_used_at) },
                ]}
                rows={clients}
                getRowId={(c) => c.id}
                empty={<ExtEmptyState summary={t("common.empty")} />}
                rowActions={(c) => (
                  <div className="ms-row">
                    <ExtButton
                      variant="ghost"
                      onClick={() => setEditing({ id: c.id, name: c.display_name || c.label || "", policy: c.expires_policy || "idle:90d" })}
                    >
                      {t("common.edit")}
                    </ExtButton>
                    {c.status === "active" ? (
                      <ExtButton variant="danger" busy={busy === `revoke:${c.id}`} onClick={() => void revokeClient(c.id)}>
                        {t("connection.clientRevoke")}
                      </ExtButton>
                    ) : null}
                  </div>
                )}
              />
            </div>
          </div>

          <div className="ms-card">
            <div className="ms-form-action-row">
              <div className="ms-field">
                <span className="ms-field-label">{t("connection.policyDays")}</span>
                <ExtTextArea rows={1} value={idleDays} onChange={(e) => setIdleDays(e.target.value)} aria-label={t("connection.policyDays")} />
              </div>
              <ExtButton variant="secondary" busy={busy === "policy"} onClick={() => void savePolicy()}>
                {t("connection.policySave")}
              </ExtButton>
            </div>
          </div>

          <div className="ms-card">
            <h3 className="ms-section-title">{t("connection.eventsTitle")}</h3>
            <div className="ms-table-wrap">
              <ExtDataTable
                columns={[
                  { key: "at", header: t("tasks.col.updated"), width: "minmax(0, 28fr)", render: (e) => formatTimestamp(e.at) },
                  { key: "kind", header: t("tasks.col.kind"), width: "minmax(0, 20fr)", mono: true, render: (e) => e.kind },
                  { key: "grant", header: t("connection.col.grant"), width: "minmax(0, 24fr)", mono: true, render: (e) => e.grant_id },
                  { key: "detail", header: t("common.status"), width: "minmax(0, 28fr)", render: (e) => e.detail || t("common.none") },
                ]}
                rows={events}
                getRowId={(e) => `${e.at}-${e.grant_id}-${e.kind}`}
                compact
                empty={<ExtEmptyState summary={t("common.empty")} />}
              />
            </div>
          </div>
        </div>
      ) : (
        <div className="ms-stack">
          <div className="ms-card">
            <ExtInspectorSection title={t("connection.tab.api")}>
              <ExtKeyValueRow
                label={t("overview.inferUrl")}
                value={inferUrl}
                mono
                copyValue={inferUrl}
              />
              <ExtKeyValueRow
                label={t("connection.tokenLabel")}
                value={tokenRevealed && token ? token : maskedToken}
                mono
                copyValue={tokenRevealed && token ? token : undefined}
              />
            </ExtInspectorSection>
            <div className="ms-row">
              {tokenRevealed ? (
                <ExtButton variant="secondary" onClick={hideToken}>
                  {t("connection.tokenHide")}
                </ExtButton>
              ) : (
                <ExtButton icon="key" variant="secondary" busy={busy === "token"} onClick={() => setRevealOpen(true)}>
                  {t("connection.tokenReveal")}
                </ExtButton>
              )}
              <ExtButton icon="refresh" variant="danger-solid" onClick={() => setRotateOpen(true)}>
                {t("connection.tokenRotate")}
              </ExtButton>
            </div>
          </div>

          <div className="ms-card">
            <div className="ms-row-between">
              <h3 className="ms-section-title">{t("connection.examplesTitle")}</h3>
              <ExtButton icon="copy" variant="secondary" onClick={() => void handleCopyExample()}>
                {t("connection.copyExample")}
              </ExtButton>
            </div>
            <pre className="ms-code-block">{curlExample}</pre>
          </div>
        </div>
      )}

      <ExtConfirmDialog
        open={revealOpen}
        title={t("connection.tokenRevealTitle")}
        consequence={t("connection.tokenRevealBody")}
        confirmLabel={t("connection.tokenRevealConfirm")}
        cancelLabel={t("common.cancel")}
        busy={busy === "token"}
        onConfirm={() => void loadToken()}
        onCancel={() => setRevealOpen(false)}
      />

      <ExtConfirmDialog
        open={rotateOpen}
        title={t("connection.tokenRotateTitle")}
        consequence={t("connection.tokenRotateBody")}
        confirmLabel={t("connection.tokenRotate")}
        cancelLabel={t("common.cancel")}
        danger
        busy={busy === "rotate"}
        onConfirm={() => void rotateToken()}
        onCancel={() => setRotateOpen(false)}
      />
    </div>
  );
}
