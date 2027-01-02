import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtConfirmDialog,
  ExtDataTable,
  ExtDecisionCard,
  ExtEmptyState,
  ExtMetricStrip,
  ExtTextArea,
  type ExtBannerError,
  type ExtMetricStripItem,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import {
  formatBytes,
  formatPercent,
  isServiceOfflineError,
  parsePositiveInt,
  toBannerError,
  toSuccessBanner,
  type NotifyToast,
} from "../helpers";
import type { TranslateFn } from "../i18n";
import type { CacheStatsResponse, StatusResponse } from "../types";

export interface CacheViewProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly status: StatusResponse | null;
  readonly serviceOffline?: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onToast?: NotifyToast;
}

export function CacheView({ api, t, status, serviceOffline = false, onRefresh }: CacheViewProps): ReactNode {
  const [stats, setStats] = useState<CacheStatsResponse | null>(null);
  const [budgetMb, setBudgetMb] = useState<string>(
    String(Math.max(1, Math.round((status?.settings?.cache_budget_bytes ?? 512 * 1024 * 1024) / (1024 * 1024)))),
  );
  const [fallbackAny, setFallbackAny] = useState<boolean>(Boolean(status?.settings?.cache_fallback_any));
  const [clearAllOpen, setClearAllOpen] = useState<boolean>(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.cacheStats();
      setStats(res);
      if (res.budget_bytes > 0) {
        setBudgetMb(String(Math.max(1, Math.round(res.budget_bytes / (1024 * 1024)))));
      }
    } catch (err) {
      if (!(serviceOffline && isServiceOfflineError(err))) {
        setBanner(toBannerError(err, t));
      }
    }
  }, [api, serviceOffline, t]);

  useEffect(() => {
    if (serviceOffline) return;
    void load();
  }, [load, serviceOffline]);

  const totals = useMemo(() => {
    let entries = 0;
    let hits = 0;
    let misses = 0;
    for (const sc of stats?.scopes ?? []) {
      entries += sc.entries;
      hits += sc.hits;
      misses += sc.misses;
    }
    return {
      entries,
      hitRate: hits + misses > 0 ? hits / (hits + misses) : null,
    };
  }, [stats]);

  const configuredBudgetBytes = status?.settings?.cache_budget_bytes ?? 0;
  const effectiveBudgetBytes =
    stats && stats.budget_bytes > 0
      ? stats.budget_bytes
      : configuredBudgetBytes > 0
        ? configuredBudgetBytes
        : null;

  const metrics: ExtMetricStripItem[] = [
    { metricKey: "used", label: t("cache.metric.used"), value: stats ? formatBytes(stats.used_bytes) : t("common.none") },
    {
      metricKey: "budget",
      label: t("cache.metric.budget"),
      value: effectiveBudgetBytes !== null ? formatBytes(effectiveBudgetBytes) : t("common.none"),
    },
    { metricKey: "entries", label: t("cache.metric.entries"), value: stats ? String(totals.entries) : t("common.none") },
    { metricKey: "hit", label: t("cache.metric.hitRate"), value: stats ? formatPercent(totals.hitRate) : t("common.none") },
  ];

  const savePolicy = async () => {
    const mb = parsePositiveInt(budgetMb);
    if (mb === null) return;
    setBusy("policy");
    setBanner(null);
    try {
      await api.settingsSave({
        cache_budget_bytes: mb * 1024 * 1024,
        cache_fallback_any: fallbackAny,
      });
      setBanner(toSuccessBanner(t("common.saved")));
      await load();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const clearScope = async (scope: string) => {
    setBusy(`clear:${scope}`);
    try {
      await api.cacheClear({ scope });
      setBanner(toSuccessBanner(t("cache.cleared")));
      await load();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const confirmClearAll = async () => {
    setBusy("clear-all");
    try {
      await api.cacheClear({ all: true });
      setClearAllOpen(false);
      setBanner(toSuccessBanner(t("cache.cleared")));
      await load();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="ms-stack">
      <div className="ms-header">
        <div>
          <h2 className="ms-title">{t("cache.title")}</h2>
          <p className="ms-subtitle">{t("cache.subtitle")}</p>
        </div>
        <div className="ms-row">
          <ExtButton icon="trash" variant="danger-solid" onClick={() => setClearAllOpen(true)}>
            {t("cache.clearAll")}
          </ExtButton>
          <ExtButton icon="refresh" variant="secondary" onClick={() => void load()}>
            {t("common.refresh")}
          </ExtButton>
        </div>
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />
      <ExtMetricStrip items={metrics} ariaLabel={t("cache.title")} />

      <div className="ms-card">
        <h3 className="ms-section-title">{t("cache.policyTitle")}</h3>
        <div className="ms-form-action-row">
          <div className="ms-field">
            <span className="ms-field-label">{t("cache.budgetMb")}</span>
            <ExtTextArea rows={1} value={budgetMb} onChange={(e) => setBudgetMb(e.target.value)} aria-label={t("cache.budgetMb")} />
          </div>
          <ExtButton variant="primary" busy={busy === "policy"} onClick={() => void savePolicy()}>
            {t("common.save")}
          </ExtButton>
        </div>
        <ExtDecisionCard
          density="row"
          title={t("cache.fallbackAny")}
          checked={fallbackAny}
          onCheckedChange={setFallbackAny}
        />
      </div>

      <div className="ms-card">
        <div className="ms-table-wrap">
          <ExtDataTable
            columns={[
              { key: "scope", header: t("cache.col.scope"), width: "minmax(0, 36fr)", mono: true, render: (s) => s.model_label || s.model || s.scope },
              { key: "entries", header: t("cache.col.entries"), width: "minmax(0, 18fr)", mono: true, render: (s) => String(s.entries) },
              { key: "bytes", header: t("cache.col.bytes"), width: "minmax(0, 20fr)", mono: true, render: (s) => formatBytes(s.bytes) },
              { key: "hits", header: t("cache.col.hits"), width: "minmax(0, 26fr)", mono: true, render: (s) => `${s.hits} / ${s.misses}` },
            ]}
            rows={stats?.scopes ?? []}
            getRowId={(s) => s.scope}
            empty={<ExtEmptyState summary={t("common.empty")} />}
            rowActions={(s) => (
              <ExtButton variant="danger" busy={busy === `clear:${s.scope}`} onClick={() => void clearScope(s.scope)}>
                {t("cache.clearScope")}
              </ExtButton>
            )}
          />
        </div>
      </div>

      <ExtConfirmDialog
        open={clearAllOpen}
        title={t("cache.clearAllTitle")}
        consequence={t("cache.clearAllBody")}
        confirmLabel={t("cache.clearAll")}
        cancelLabel={t("common.cancel")}
        danger
        busy={busy === "clear-all"}
        onConfirm={() => void confirmClearAll()}
        onCancel={() => setClearAllOpen(false)}
      />
    </div>
  );
}
