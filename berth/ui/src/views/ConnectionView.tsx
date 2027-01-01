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
  formatTimestamp,
  parseNonNegativeInt,
  routeTone,
  toBannerError,
  toSuccessBanner,
} from "../helpers";
import type { TranslateFn } from "../i18n";
import type { ClientEventView, ClientView, SidecarStatusResult } from "../types";

export interface ConnectionViewProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly sidecarStatus: SidecarStatusResult | null;
  readonly onRefresh: () => Promise<void>;
}

type ConnSubTab = "clients" | "api";
type ClientFilter = "active" | "ended" | "all";

export function ConnectionView({ api, t, sidecarStatus, onRefresh }: ConnectionViewProps): ReactNode {
  const [subTab, setSubTab] = useState<ConnSubTab>("clients");
  const [filter, setFilter] = useState<ClientFilter>("active");
  const [clients, setClients] = useState<ClientView[]>([]);
  const [events, setEvents] = useState<ClientEventView[]>([]);
  const [idleDays, setIdleDays] = useState<string>("90");
  const [editing, setEditing] = useState<{ id: string; name: string; policy: string } | null>(null);
  const [token, setToken] = useState<string>("");
  const [tokenRevealed, setTokenRevealed] = useState<boolean>(false);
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
      setBanner(toBannerError(err, t));
    }
  }, [api, filter, t]);

  useEffect(() => {
    if (subTab === "clients") {
      void loadClients();
    }
  }, [subTab, loadClients]);

  const loadToken = useCallback(async () => {
    setBusy("token");
    try {
      const res = await api.tokenGet();
      setToken(res.token ?? "");
      setTokenRevealed(true);
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  }, [api, t]);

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
  const curlExample = `curl -H "Authorization: Bearer ${tokenRevealed && token ? token : "<TOKEN>"}" ${inferUrl}/api/v1/status`;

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
                    <ExtSelect
                      label={t("connection.clientExpiry")}
                      value={editing.policy}
                      options={[
                        { value: "idle:30d", label: "idle:30d" },
                        { value: "idle:90d", label: "idle:90d" },
                        { value: "idle:180d", label: "idle:180d" },
                        { value: "never", label: "never" },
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
                  { key: "name", header: t("common.name"), width: "24%", render: (c) => c.display_name || c.label || c.client_id },
                  { key: "type", header: "Type", width: "18%", mono: true, render: (c) => c.client_type },
                  { key: "status", header: t("common.status"), width: "16%", render: (c) => <ExtStatusBadge tone={routeTone(c.status)} label={c.status} /> },
                  { key: "policy", header: t("connection.clientExpiry"), width: "16%", mono: true, render: (c) => c.expires_policy || t("common.none") },
                  { key: "last", header: t("tasks.col.updated"), width: "26%", render: (c) => formatTimestamp(c.last_used_at) },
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
            <div className="ms-row">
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
                  { key: "at", header: t("tasks.col.updated"), width: "28%", render: (e) => formatTimestamp(e.at) },
                  { key: "kind", header: t("tasks.col.kind"), width: "20%", mono: true, render: (e) => e.kind },
                  { key: "grant", header: "Grant", width: "24%", mono: true, render: (e) => e.grant_id },
                  { key: "detail", header: t("common.status"), width: "28%", render: (e) => e.detail || t("common.none") },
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
                copyValue={token || undefined}
              />
            </ExtInspectorSection>
            <div className="ms-row">
              {tokenRevealed ? (
                <ExtButton variant="secondary" onClick={() => setTokenRevealed(false)}>
                  {t("connection.tokenHide")}
                </ExtButton>
              ) : (
                <ExtButton icon="key" variant="secondary" busy={busy === "token"} onClick={() => void loadToken()}>
                  {t("connection.tokenReveal")}
                </ExtButton>
              )}
              <ExtButton icon="refresh" variant="danger" onClick={() => setRotateOpen(true)}>
                {t("connection.tokenRotate")}
              </ExtButton>
            </div>
          </div>

          <div className="ms-card">
            <h3 className="ms-section-title">{t("connection.examplesTitle")}</h3>
            <pre className="ms-code-block">{curlExample}</pre>
          </div>
        </div>
      )}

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
