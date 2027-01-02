import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ExtAnchoredMenu,
  ExtBanner,
  ExtButton,
  ExtConfirmDialog,
  ExtCopyPill,
  ExtDataTable,
  ExtEmptyState,
  ExtFormRow,
  ExtIconButton,
  ExtInspectorSection,
  ExtKeyValueRow,
  ExtPathChip,
  ExtRelativeTime,
  ExtSegmented,
  ExtSkeletonPanel,
  ExtStatusBadge,
  ExtTextField,
  ExtToolbar,
  ExtToolbarSpacer,
  extMenuAnchor,
  type ExtBannerError,
  type ExtDataTableColumn,
  type ExtDataTableSort,
  type ExtMenuAnchorPoint,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import {
  copyToClipboard,
  isServiceOfflineError,
  parseNonNegativeInt,
  routeTone,
  statusLabel,
  toBannerError,
  type NotifyToast,
} from "../helpers";
import type { TranslateFn } from "../i18n";
import type { ClientEventView, ClientView, SidecarStatusResult } from "../types";
import { ConnectionClientDialog, type ClientEditDraft } from "./ConnectionClientDialog";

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

interface ClientMenuState {
  readonly client: ClientView;
  readonly anchor: ExtMenuAnchorPoint;
}

function parseTimestampMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function sortRows<T>(rows: readonly T[], columns: readonly ExtDataTableColumn<T>[], sort: ExtDataTableSort): T[] {
  const getter = columns.find((item) => item.key === sort.key)?.sortValue;
  if (!getter) return [...rows];
  const factor = sort.dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = getter(a);
    const vb = getter(b);
    return typeof va === "number" && typeof vb === "number" ? (va - vb) * factor : String(va).localeCompare(String(vb)) * factor;
  });
}

export function ConnectionView({
  api,
  t,
  sidecarStatus,
  serviceOffline = false,
  onRefresh,
  onToast,
}: ConnectionViewProps): ReactNode {
  const [subTab, setSubTab] = useState<ConnSubTab>("clients");
  const [filter, setFilter] = useState<ClientFilter>("active");
  const [clients, setClients] = useState<ClientView[]>([]);
  const [events, setEvents] = useState<ClientEventView[]>([]);
  const [initialLoading, setInitialLoading] = useState<boolean>(!serviceOffline);
  const [idleDays, setIdleDays] = useState<string>("90");
  const [editing, setEditing] = useState<ClientEditDraft | null>(null);
  const [editError, setEditError] = useState<ExtBannerError | null>(null);
  const [menuState, setMenuState] = useState<ClientMenuState | null>(null);
  const [clientSort, setClientSort] = useState<ExtDataTableSort>({ key: "last", dir: "desc" });
  const [eventSort, setEventSort] = useState<ExtDataTableSort>({ key: "at", dir: "desc" });
  const [token, setToken] = useState<string>("");
  const [tokenRevealed, setTokenRevealed] = useState<boolean>(false);
  const [revealOpen, setRevealOpen] = useState<boolean>(false);
  const [rotateOpen, setRotateOpen] = useState<boolean>(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);
  const menuAnchorRefs = useRef<Map<string, HTMLSpanElement>>(new Map());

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
    } finally {
      setInitialLoading(false);
    }
  }, [api, filter, serviceOffline, t]);

  useEffect(() => {
    if (serviceOffline) {
      setInitialLoading(false);
      return;
    }
    if (subTab === "clients") {
      void loadClients();
    }
  }, [subTab, loadClients, serviceOffline]);

  const loadToken = useCallback(async () => {
    setBusy("token");
    setBanner(null);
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

  const parsedIdleDays = parseNonNegativeInt(idleDays);

  const savePolicy = async () => {
    if (parsedIdleDays === null) return;
    setBusy("policy");
    setBanner(null);
    try {
      await api.clientsPolicySet(parsedIdleDays);
      onToast?.(t("common.saved"), "ok");
      await loadClients();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const pruneClients = async () => {
    setBusy("prune");
    setBanner(null);
    try {
      const res = await api.clientsPrune();
      onToast?.(t("connection.pruned", { count: res.pruned ?? 0 }), "ok");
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
    setEditError(null);
    setBanner(null);
    try {
      await api.clientUpdate(editing.id, {
        display_name: editing.name.trim() || undefined,
        expires_policy: editing.policy,
      });
      setEditing(null);
      onToast?.(t("common.saved"), "ok");
      await loadClients();
      await onRefresh();
    } catch (err) {
      setEditError(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const revokeClient = async (id: string) => {
    setBusy(`revoke:${id}`);
    setBanner(null);
    try {
      await api.clientDelete(id);
      onToast?.(t("common.saved"), "ok");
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
    setBanner(null);
    try {
      const res = await api.tokenRotate();
      setToken(res.token ?? "");
      setTokenRevealed(true);
      setRotateOpen(false);
      onToast?.(t("connection.tokenRotated"), "ok");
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
      onToast?.(t("common.copied"), "info");
    }
  };

  const clientColumns = useMemo<ExtDataTableColumn<ClientView>[]>(() => [
    { key: "name", header: t("common.name"), width: "minmax(0, 24fr)", sortValue: (c) => c.display_name || c.label || c.client_id, render: (c) => c.display_name || c.label || c.client_id },
    { key: "type", header: t("tasks.col.kind"), width: "minmax(0, 18fr)", mono: true, sortValue: (c) => c.client_type, render: (c) => c.client_type },
    { key: "status", header: t("common.status"), width: "minmax(0, 16fr)", sortValue: (c) => c.status, render: (c) => <ExtStatusBadge tone={routeTone(c.status)} label={statusLabel(c.status, t)} /> },
    { key: "policy", header: t("connection.clientExpiry"), width: "minmax(0, 16fr)", mono: true, sortValue: (c) => c.expires_policy || "", render: (c) => c.expires_policy || t("common.none") },
    { key: "last", header: t("tasks.col.updated"), width: "minmax(0, 26fr)", sortValue: (c) => parseTimestampMs(c.last_used_at), render: (c) => <ExtRelativeTime iso={c.last_used_at ?? undefined} /> },
  ], [t]);

  const eventColumns = useMemo<ExtDataTableColumn<ClientEventView>[]>(() => [
    { key: "at", header: t("tasks.col.updated"), width: "minmax(0, 28fr)", sortValue: (e) => parseTimestampMs(e.at), render: (e) => <ExtRelativeTime iso={e.at || undefined} /> },
    { key: "kind", header: t("tasks.col.kind"), width: "minmax(0, 20fr)", mono: true, sortValue: (e) => e.kind, render: (e) => e.kind },
    { key: "grant", header: t("connection.col.grant"), width: "minmax(0, 24fr)", mono: true, sortValue: (e) => e.grant_id, render: (e) => e.grant_id },
    { key: "detail", header: t("common.status"), width: "minmax(0, 28fr)", sortValue: (e) => e.detail || "", render: (e) => e.detail || t("common.none") },
  ], [t]);

  const sortedClients = useMemo(() => sortRows(clients, clientColumns, clientSort), [clients, clientColumns, clientSort]);
  const sortedEvents = useMemo(() => sortRows(events, eventColumns, eventSort), [events, eventColumns, eventSort]);

  const openClientEdit = (client: ClientView) => {
    setEditError(null);
    setEditing({
      id: client.id,
      name: client.display_name || client.label || "",
      policy: client.expires_policy || "idle:90d",
    });
  };

  return (
    <div className="ms-stack">
      <div className="ms-header">
        <div>
          <h2 className="ms-title">{t("connection.title")}</h2>
          <p className="ms-subtitle">{t("connection.subtitle")}</p>
        </div>
        <div className="ms-row">
          <ExtSegmented<ConnSubTab>
            ariaLabel={t("connection.title")}
            value={subTab}
            onChange={setSubTab}
            options={[
              { value: "clients", label: t("connection.tab.clients"), count: clients.length },
              { value: "api", label: t("connection.tab.api") },
            ]}
          />
          <ExtButton
            icon="refresh"
            size="sm"
            variant="secondary"
            onClick={() => void (subTab === "clients" ? loadClients() : onRefresh())}
          >
            {t("common.refresh")}
          </ExtButton>
        </div>
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />

      {subTab === "clients" ? (
        <div className="ms-stack">
          <div className="ms-card">
            <ExtKeyValueRow
              label={t("connection.extensionDir")}
              value={extDir ? <ExtPathChip path={extDir} fill tone="text" size="body" /> : t("common.none")}
            />
          </div>

          <ExtToolbar ariaLabel={t("connection.tab.clients")}>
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
            <ExtToolbarSpacer />
            <ExtButton variant="secondary" busy={busy === "prune"} onClick={() => void pruneClients()}>
              {t("connection.prune")}
            </ExtButton>
          </ExtToolbar>

          {initialLoading && !serviceOffline && clients.length === 0 && events.length === 0 ? (
            <ExtSkeletonPanel variant="table" rows={4} />
          ) : (
            <>
              <div className="ms-card">
                <div className="ms-table-wrap">
                  <ExtDataTable
                    columns={clientColumns}
                    rows={sortedClients}
                    getRowId={(c) => c.id}
                    sort={clientSort}
                    onSortChange={setClientSort}
                    hideHeaderWhenEmpty
                    rowActionLayout="iconPair"
                    rowActionsReveal="hover"
                    empty={<ExtEmptyState summary={t("common.empty")} />}
                    rowActions={(c) => (
                      <>
                        <ExtIconButton
                          icon="edit"
                          label={t("common.edit")}
                          onClick={(event) => {
                            event?.stopPropagation?.();
                            openClientEdit(c);
                          }}
                        />
                        {c.status === "active" ? (
                          <span
                            ref={(el) => {
                              if (el) {
                                menuAnchorRefs.current.set(c.id, el);
                              } else {
                                menuAnchorRefs.current.delete(c.id);
                              }
                            }}
                          >
                            <ExtIconButton
                              icon="more"
                              label={t("common.moreActions")}
                              hasPopup="menu"
                              expanded={menuState?.client.id === c.id}
                              busy={busy === `revoke:${c.id}`}
                              onClick={(event) => {
                                event?.stopPropagation?.();
                                const el = menuAnchorRefs.current.get(c.id);
                                if (el) {
                                  setMenuState({ client: c, anchor: extMenuAnchor({ currentTarget: el }, "end") });
                                }
                              }}
                            />
                          </span>
                        ) : null}
                      </>
                    )}
                  />
                </div>
              </div>

              <div className="ms-card">
                <div className="ms-form-action-row">
                  <div className="ms-field">
                    <ExtFormRow label={t("connection.policyDays")}>
                      <ExtTextField
                        type="number"
                        min={0}
                        inputMode="numeric"
                        mono
                        value={idleDays}
                        aria-invalid={parsedIdleDays === null}
                        onChange={(e) => setIdleDays(e.target.value)}
                        aria-label={t("connection.policyDays")}
                      />
                    </ExtFormRow>
                  </div>
                  <ExtButton
                    variant="secondary"
                    busy={busy === "policy"}
                    disabled={parsedIdleDays === null}
                    onClick={() => void savePolicy()}
                  >
                    {t("connection.policySave")}
                  </ExtButton>
                </div>
              </div>

              <div className="ms-card">
                <h3 className="ms-section-title">{t("connection.eventsTitle")}</h3>
                <div className="ms-table-wrap">
                  <ExtDataTable
                    columns={eventColumns}
                    rows={sortedEvents}
                    getRowId={(e) => `${e.at}-${e.grant_id}-${e.kind}`}
                    sort={eventSort}
                    onSortChange={setEventSort}
                    hideHeaderWhenEmpty
                    compact
                    empty={<ExtEmptyState summary={t("common.empty")} />}
                  />
                </div>
              </div>
            </>
          )}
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
                value={tokenRevealed && token ? <ExtCopyPill value={token} tone="warn" /> : maskedToken}
                mono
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

      {menuState ? (
        <ExtAnchoredMenu
          anchor={menuState.anchor}
          onClose={() => setMenuState(null)}
          label={t("common.moreActions")}
          size="compact"
          items={[
            {
              label: t("connection.clientRevoke"),
              icon: "trash",
              danger: true,
              disabled: busy === `revoke:${menuState.client.id}`,
              action: () => void revokeClient(menuState.client.id),
            },
          ]}
        />
      ) : null}

      <ConnectionClientDialog
        draft={editing}
        t={t}
        submitting={busy === "edit-client"}
        error={editError}
        onChange={setEditing}
        onClose={() => {
          setEditing(null);
          setEditError(null);
        }}
        onSubmit={() => void saveClientEdit()}
      />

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
