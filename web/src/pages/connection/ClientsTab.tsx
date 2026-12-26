import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Button,
  CopyField,
  IconCheck,
  IconExternalLink,
  IconTrash,
  SegmentedControl,
  runTracked,
  toast,
  useFeedbackStore,
} from "@shared/design-system";
import { api, isDesktopMode, nativeCommand } from "../../api";
import type {
  ClientPairingTicket,
  ClientStatusFilter,
  ClientView,
} from "../../llm-types";
import type { StatusResponse } from "../../types";
import { DangerConfirm } from "../../ui/danger-confirm";
import { DataTable } from "../../ui/data-table";
import { FaultBanner } from "../../ui/fault-banner";
import { IconPlug } from "../../ui/icons";
import { Menu, type MenuItem } from "../../ui/overlays";
import { EmptyState, Section, Skeleton } from "../../ui/primitives";
import { SavedHint, useSavedHint } from "../../ui/saved-hint";
import { StatusText } from "../../ui/status-text";
import { ClientDetailDrawer } from "./ClientDetailDrawer";
import {
  buildClientColumns,
  buildClientTableRows,
  type ClientTableRow,
} from "./client-table";
import {
  canOpenExtensionDir,
  getClientDisplayName,
  policyLabel,
} from "./model";

const IDLE_POLICY_OPTIONS = [30, 90, 180, 0] as const;

type BulkRevokeMode = "t3_powertools" | "all_except_online" | null;

export function ClientsTab({
  data,
  en,
  active,
  onRefresh,
  onClientCountChange,
}: {
  data: StatusResponse;
  en: boolean;
  active: boolean;
  onRefresh: () => Promise<void>;
  onClientCountChange: (count: number) => void;
}) {
  const lang = en ? "en" : "zh-CN";
  const store = useFeedbackStore();
  const [policySavedToken, markPolicySaved] = useSavedHint();

  const [filter, setFilter] = useState<ClientStatusFilter>("active");
  const [clients, setClients] = useState<ClientView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [idleDays, setIdleDays] = useState<number>(90);
  const [selectedClient, setSelectedClient] = useState<ClientView | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ClientView | null>(null);
  const [bulkMode, setBulkMode] = useState<BulkRevokeMode>(null);
  const [showExtGuideModal, setShowExtGuideModal] = useState(false);

  const prevActiveRef = useRef(active);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadClients = useCallback(
    async (statusFilter: ClientStatusFilter, opts?: { initial?: boolean }) => {
      if (opts?.initial) setLoading(true);
      setLoadError(false);
      try {
        const res = await api<{ clients: ClientView[] }>(
          `/api/v1/clients?status=${statusFilter}`,
          undefined,
          { silent: true },
        );
        if (!mountedRef.current) return;
        const list = res.clients || [];
        setClients(list);
        if (statusFilter === "active") {
          onClientCountChange(list.length);
        }
        setSelectedClient((prev) => {
          if (!prev) return null;
          const updated = list.find((c) => c.id === prev.id);
          return updated ?? prev;
        });
      } catch {
        if (!mountedRef.current) return;
        setLoadError(true);
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    },
    [onClientCountChange],
  );

  const loadPolicy = useCallback(async () => {
    try {
      const res = await api<{ idle_days: number }>("/api/v1/clients/policy", undefined, {
        silent: true,
      });
      if (mountedRef.current && typeof res.idle_days === "number") {
        setIdleDays(res.idle_days);
      }
    } catch {
      // non-fatal
    }
  }, []);

  useEffect(() => {
    void loadClients(filter, { initial: clients.length === 0 });
  }, [filter, loadClients]);

  useEffect(() => {
    void loadPolicy();
  }, [loadPolicy]);

  useEffect(() => {
    if (!prevActiveRef.current && active) {
      void loadClients(filter);
      void loadPolicy();
    }
    prevActiveRef.current = active;
  }, [active, filter, loadClients, loadPolicy]);

  const ext = data.extension;
  const pending: ClientPairingTicket[] = useMemo(
    () => (ext?.pending_pairings || []).filter((p) => p.status === "pending"),
    [ext?.pending_pairings],
  );
  const hasBrowserExtGrant = useMemo(() => {
    if (filter === "active") {
      return clients.some((c) => c.client_type === "browser_extension" && c.status === "active");
    }
    return (ext?.grants || []).some(
      (g) => (g.client_type || "browser_extension") === "browser_extension",
    );
  }, [filter, clients, ext?.grants]);

  const rows = useMemo(
    () => buildClientTableRows(pending, clients),
    [pending, clients],
  );

  const t3Count = useMemo(
    () =>
      (filter === "active"
        ? clients
        : (ext?.grants || []).map((g) => ({
            client_type: g.client_type || "browser_extension",
            status: g.status || "active",
          }))
      ).filter((c) => c.client_type === "t3_powertools" && c.status === "active").length,
    [filter, clients, ext?.grants],
  );

  const onlineCount = useMemo(
    () => clients.filter((c) => c.status === "active" && c.online).length,
    [clients],
  );

  const offlineActiveCount = useMemo(
    () =>
      (filter === "active"
        ? clients
        : (ext?.grants || []).map((g) => ({
            online: Boolean(g.online),
            status: g.status || "active",
          }))
      ).filter((c) => c.status === "active" && !c.online).length,
    [filter, clients, ext?.grants],
  );

  const showOpenExtDir = canOpenExtensionDir({ pluginMode: data.plugin_mode });
  const openExtensionDir = () => {
    if (!showOpenExtDir) return;
    void runTracked({ key: "conn:open-ext-dir", scope: "connection", lang }, async () => {
      if (isDesktopMode) {
        await nativeCommand("open-extension-dir");
      } else {
        await api("/api/v1/extension/open-dir", {});
      }
    });
  };

  const handleReview = useCallback((requestId: string) => {
    window.dispatchEvent(new CustomEvent("mistral:review-pairing", { detail: requestId }));
  }, []);

  const handleSetPolicy = (days: number) =>
    void runTracked({ key: "conn:idle-policy", scope: "connection", lang }, async () => {
      const res = await api<{ idle_days: number }>(
        "/api/v1/clients/policy",
        { idle_days: days },
        { method: "PUT" },
      );
      setIdleDays(res.idle_days);
      markPolicySaved();
      await loadClients(filter);
    });

  const handlePrune = () =>
    void runTracked({ key: "conn:prune", scope: "connection", lang }, async () => {
      const res = await api<{ pruned: number }>("/api/v1/clients/prune", {});
      toast(
        en ? `Pruned ${res.pruned} ended records.` : `已清理 ${res.pruned} 条`,
        "success",
      );
      await loadClients(filter);
    });

  const handleConfirmRevokeSingle = async () => {
    if (!revokeTarget) return;
    const target = revokeTarget;
    await runTracked({ key: `conn:revoke:${target.id}`, scope: "connection", lang }, async () => {
      await api(`/api/v1/clients/${encodeURIComponent(target.id)}`, undefined, {
        method: "DELETE",
      });
      setRevokeTarget(null);
      if (selectedClient?.id === target.id) {
        setSelectedClient(null);
      }
      toast(
        en
          ? `Revoked ${getClientDisplayName(target, en)}.`
          : `已撤销「${getClientDisplayName(target, en)}」。`,
        "success",
      );
      await Promise.all([loadClients(filter), onRefresh()]);
    });
  };

  const handleConfirmBulkRevoke = async () => {
    if (!bulkMode) return;
    const mode = bulkMode;
    await runTracked({ key: `conn:bulk:${mode}`, scope: "connection", lang }, async () => {
      const body =
        mode === "t3_powertools"
          ? { client_type: "t3_powertools" }
          : { all: true, except_online: true };
      const res = await api<{ revoked: number }>("/api/v1/clients/revoke", body);
      setBulkMode(null);
      toast(
        en ? `Revoked ${res.revoked} clients.` : `已撤销 ${res.revoked} 个客户端`,
        "success",
      );
      await Promise.all([loadClients(filter), onRefresh()]);
    });
  };

  const columns = useMemo(
    () =>
      buildClientColumns({
        en,
        bundleVersion: ext?.bundle_version,
        onReview: handleReview,
        onOpenDetail: (client) => setSelectedClient(client),
        onRevoke: (client) => setRevokeTarget(client),
        renderStatus: (p) => (
          <StatusText state={p.state} label={p.label} title={p.title} dot={p.dot} lang={lang} />
        ),
        renderActionButton: (p) => (
          <Button size="sm" variant={p.variant} onClick={p.onClick}>
            {p.label}
          </Button>
        ),
      }),
    [en, ext?.bundle_version, handleReview, lang],
  );

  const rowMenu = useCallback(
    (row: ClientTableRow): MenuItem[] => {
      if (row.kind !== "client" || row.client.status !== "active") return [];
      return [
        {
          key: "revoke",
          label: en ? "Revoke" : "撤销",
          icon: <IconTrash size={14} />,
          danger: true,
          onSelect: () => setRevokeTarget(row.client),
        },
      ];
    },
    [en],
  );

  const sectionMenuItems: MenuItem[] = [
    ...IDLE_POLICY_OPTIONS.map((days) => ({
      key: `policy-${days}`,
      label: en
        ? `Idle expiry: ${policyLabel(days, en)}`
        : `闲置失效：${policyLabel(days, en)}`,
      icon: idleDays === days ? <IconCheck size={14} /> : undefined,
      onSelect: () => handleSetPolicy(days),
    })),
    {
      key: "revoke-t3",
      label: en ? "Revoke all T3 PowerTools" : "撤销全部 T3 PowerTools",
      danger: true,
      disabled: t3Count === 0,
      onSelect: () => setBulkMode("t3_powertools"),
    },
    {
      key: "revoke-offline",
      label: en ? "Revoke all (keep online)" : "撤销全部（保留在线的）",
      danger: true,
      disabled: offlineActiveCount === 0,
      onSelect: () => setBulkMode("all_except_online"),
    },
    {
      key: "prune",
      label: en ? "Prune ended records" : "清理已失效记录",
      onSelect: handlePrune,
    },
    ...(hasBrowserExtGrant
      ? [
          {
            key: "install-ext",
            label: en ? "Install browser extension" : "安装浏览器扩展",
            icon: <IconExternalLink size={14} />,
            onSelect: () => setShowExtGuideModal((v) => !v),
          },
        ]
      : []),
  ];

  const extGuideCard = (
    <Section
      title={en ? "Install the browser extension" : "安装浏览器扩展"}
      description={
        en
          ? "Once: in Chrome, Edge or ego, turn on Developer mode, choose Load unpacked and pick this folder. After mistral updates, click Reload on the Extensions page to apply the new extension version."
          : "只需一次：在 Chrome、Edge 或 ego 的扩展页打开开发者模式，选「加载已解压的扩展程序」并选中这个目录。mistral 更新后，在扩展管理页点「刷新」即可应用新版本。"
      }
      actions={
        showOpenExtDir ? (
          <Button size="sm" icon={<IconExternalLink size={14} />} onClick={openExtensionDir}>
            {en ? "Open folder" : "打开目录"}
          </Button>
        ) : undefined
      }
    >
      <CopyField
        label={
          en
            ? `Extension folder · bundled v${ext?.bundle_version || "?"}`
            : `扩展目录 · 随附 v${ext?.bundle_version || "?"}`
        }
        value={ext?.directory || ""}
        lang={lang}
      />
    </Section>
  );

  return (
    <div class="conn-tab-body">
      <Section
        title={en ? "Authorized clients" : "已授权客户端"}
        description={
          en
            ? "Each client receives its own credential after you approve it."
            : "每个客户端在你点「允许」后拿到自己的凭证；撤销只影响那一个客户端。"
        }
        actions={
          <div class="conn-section-actions">
            <SavedHint token={policySavedToken} lang={lang} />
            <Menu
              label={en ? "More client actions" : "更多客户端操作"}
              text={en ? "Bulk actions" : "批量管理"}
              items={sectionMenuItems}
            />
          </div>
        }
        flush
      >
        <div class="conn-filter-bar">
          <SegmentedControl<ClientStatusFilter>
            ariaLabel={en ? "Filter clients by status" : "按状态筛选客户端"}
            value={filter}
            options={[
              { value: "active", label: en ? "Active" : "有效" },
              { value: "ended", label: en ? "Ended" : "已失效" },
              { value: "all", label: en ? "All" : "全部" },
            ]}
            onChange={(next) => setFilter(next)}
          />
          <span class="ui-muted ui-num conn-filter-count">
            {/* 有效数与在线数页头已写，这里不重复；只说明列表里多出来的待审批行（WL 视觉复审 C #4）。 */}
            {filter === "active"
              ? pending.length > 0
                ? en
                  ? `Includes ${pending.length} pending`
                  : `含 ${pending.length} 个待审批`
                : null
              : filter === "ended"
                ? en
                  ? `${clients.length} ended`
                  : `${clients.length} 个已失效`
                : en
                  ? `${clients.length} total`
                  : `共 ${clients.length} 个`}
          </span>
        </div>

        {loadError ? (
          <div class="conn-pad">
            <FaultBanner
              reason={en ? "Could not load clients." : "无法加载客户端列表。"}
              action={{
                label: en ? "Retry" : "重试",
                onClick: () => void loadClients(filter),
              }}
              lang={lang}
            />
          </div>
        ) : null}

        {loading && rows.length === 0 ? (
          <div class="conn-pad">
            <Skeleton rows={3} label={en ? "Loading clients" : "正在加载客户端"} />
          </div>
        ) : (
          <DataTable<ClientTableRow>
            columns={columns}
            rows={rows}
            rowKey={(row) => row.key}
            label={en ? "Clients list" : "客户端列表"}
            fixedLayout
            wrapClassName="conn-table-wrap"
            rowMenu={rowMenu}
            narrowAt={720}
            empty={
              <EmptyState
                icon={<IconPlug size={20} />}
                title={
                  filter === "ended"
                    ? en
                      ? "No ended clients"
                      : "没有已失效的客户端"
                    : en
                      ? "No clients yet"
                      : "还没有客户端连接"
                }
              >
                {filter === "ended"
                  ? en
                    ? "Revoked, expired and replaced clients appear here."
                    : "已撤销、过期或被替换的客户端会显示在这里。"
                  : en
                    ? "Click Pair in the browser extension, then allow it here. T3 PowerTools asks automatically while it is running."
                    : "在浏览器扩展里点「配对」，再回到这里允许；T3 PowerTools 开着时会自动发起。"}
              </EmptyState>
            }
          />
        )}
      </Section>

      {!hasBrowserExtGrant || showExtGuideModal ? extGuideCard : null}

      <ClientDetailDrawer
        client={selectedClient}
        en={en}
        hidden={!active}
        onClose={() => setSelectedClient(null)}
        onUpdated={async (next) => {
          setSelectedClient(next);
          await Promise.all([loadClients(filter), onRefresh()]);
        }}
        onRequestRevoke={(client) => setRevokeTarget(client)}
      />

      <DangerConfirm
        open={Boolean(revokeTarget)}
        level="single"
        title={
          revokeTarget
            ? en
              ? `Revoke ${getClientDisplayName(revokeTarget, en)}?`
              : `撤销「${getClientDisplayName(revokeTarget, en)}」？`
            : ""
        }
        target={revokeTarget ? getClientDisplayName(revokeTarget, en) : undefined}
        confirmLabel={en ? "Revoke" : "撤销"}
        recoverable={false}
        busy={Boolean(revokeTarget && store.isBusy(`conn:revoke:${revokeTarget.id}`))}
        lang={lang}
        onCancel={() => setRevokeTarget(null)}
        onConfirm={() => void handleConfirmRevokeSingle()}
      />

      <DangerConfirm
        open={bulkMode !== null}
        level="bulk"
        title={
          bulkMode === "t3_powertools"
            ? en
              ? "Revoke all T3 PowerTools?"
              : "撤销全部 T3 PowerTools？"
            : en
              ? "Revoke all offline clients?"
              : "撤销全部（保留在线的）？"
        }
        count={bulkMode === "t3_powertools" ? t3Count : offlineActiveCount}
        confirmLabel={en ? "Revoke" : "撤销"}
        recoverable={false}
        busy={Boolean(bulkMode && store.isBusy(`conn:bulk:${bulkMode}`))}
        lang={lang}
        onCancel={() => setBulkMode(null)}
        onConfirm={() => void handleConfirmBulkRevoke()}
      />
    </div>
  );
}
