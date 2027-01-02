import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtConfirmDialog,
  ExtDataTable,
  ExtEmptyState,
  ExtFormRow,
  ExtMetricStrip,
  ExtSettingRow,
  ExtSkeletonPanel,
  ExtSwitch,
  ExtTextField,
  type ExtBannerError,
  type ExtDataTableColumn,
  type ExtDataTableSort,
  type ExtMetricStripItem,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import {
  formatBytes,
  isServiceOfflineError,
  parsePositiveInt,
  toBannerError,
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

type CacheScopeRow = CacheStatsResponse["scopes"][number];

function sortScopes(
  rows: readonly CacheScopeRow[],
  columns: readonly ExtDataTableColumn<CacheScopeRow>[],
  sort: ExtDataTableSort,
): CacheScopeRow[] {
  const col = columns.find((item) => item.key === sort.key);
  const getter = col?.sortValue;
  if (!getter) return [...rows];
  const factor = sort.dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = getter(a);
    const vb = getter(b);
    if (typeof va === "number" && typeof vb === "number") {
      return (va - vb) * factor;
    }
    return String(va).localeCompare(String(vb)) * factor;
  });
}

export function CacheView({
  api,
  t,
  status,
  serviceOffline = false,
  onRefresh,
  onToast,
}: CacheViewProps): ReactNode {
  const [stats, setStats] = useState<CacheStatsResponse | null>(null);
  const [initialLoading, setInitialLoading] = useState<boolean>(!serviceOffline);
  const [budgetMb, setBudgetMb] = useState<string>(
    String(Math.max(1, Math.round((status?.settings?.cache_budget_bytes ?? 512 * 1024 * 1024) / (1024 * 1024)))),
  );
  const [fallbackAny, setFallbackAny] = useState<boolean>(Boolean(status?.settings?.cache_fallback_any));
  const [scopeSort, setScopeSort] = useState<ExtDataTableSort>({ key: "bytes", dir: "desc" });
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
    } finally {
      setInitialLoading(false);
    }
  }, [api, serviceOffline, t]);

  useEffect(() => {
    if (serviceOffline) {
      setInitialLoading(false);
      return;
    }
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
      hits,
      misses,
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

  const usedPct =
    stats !== null && effectiveBudgetBytes !== null && effectiveBudgetBytes > 0
      ? Math.min(100, Math.max(0, Math.round((stats.used_bytes / effectiveBudgetBytes) * 100)))
      : undefined;

  const usedTone: ExtMetricStripItem["tone"] =
    usedPct === undefined ? "neutral" : usedPct >= 95 ? "danger" : usedPct >= 80 ? "warn" : "ok";

  const hitPct =
    totals.hitRate !== null
      ? Math.min(100, Math.max(0, Math.round(totals.hitRate * 100)))
      : undefined;

  const hitTone: ExtMetricStripItem["tone"] =
    hitPct === undefined ? "neutral" : hitPct >= 60 ? "ok" : hitPct >= 25 ? "warn" : "neutral";

  const metrics: ExtMetricStripItem[] = [
    {
      metricKey: "used",
      label: t("cache.metric.used"),
      value: stats ? formatBytes(stats.used_bytes) : t("common.none"),
      progressPct: usedPct,
      sub: usedPct !== undefined ? `${usedPct}%` : undefined,
      tone: usedTone,
    },
    {
      metricKey: "budget",
      label: t("cache.metric.budget"),
      value: effectiveBudgetBytes !== null ? formatBytes(effectiveBudgetBytes) : t("common.none"),
      tone: "neutral",
    },
    {
      metricKey: "entries",
      label: t("cache.metric.entries"),
      value: stats ? String(totals.entries) : t("common.none"),
      tone: "neutral",
    },
    {
      metricKey: "hit",
      label: t("cache.metric.hitRate"),
      value: stats && hitPct !== undefined ? String(hitPct) : t("common.none"),
      unit: stats && hitPct !== undefined ? "%" : undefined,
      progressPct: hitPct,
      sub: stats ? `${totals.hits} / ${totals.misses}` : undefined,
      tone: hitTone,
    },
  ];

  const scopeColumns = useMemo<ExtDataTableColumn<CacheScopeRow>[]>(
    () => [
      {
        key: "scope",
        header: t("cache.col.scope"),
        width: "minmax(0, 36fr)",
        mono: true,
        sortValue: (s) => s.model_label || s.model || s.scope,
        render: (s) => s.model_label || s.model || s.scope,
      },
      {
        key: "entries",
        header: t("cache.col.entries"),
        width: "minmax(0, 18fr)",
        mono: true,
        sortValue: (s) => s.entries,
        render: (s) => String(s.entries),
      },
      {
        key: "bytes",
        header: t("cache.col.bytes"),
        width: "minmax(0, 20fr)",
        mono: true,
        sortValue: (s) => s.bytes,
        render: (s) => formatBytes(s.bytes),
      },
      {
        key: "hits",
        header: t("cache.col.hits"),
        width: "minmax(0, 26fr)",
        mono: true,
        sortValue: (s) => s.hits,
        render: (s) => `${s.hits} / ${s.misses}`,
      },
    ],
    [t],
  );

  const sortedScopes = useMemo(
    () => sortScopes(stats?.scopes ?? [], scopeColumns, scopeSort),
    [stats, scopeColumns, scopeSort],
  );

  const parsedBudgetMb = parsePositiveInt(budgetMb);

  const savePolicy = async () => {
    if (parsedBudgetMb === null) return;
    setBusy("policy");
    setBanner(null);
    try {
      await api.settingsSave({
        cache_budget_bytes: parsedBudgetMb * 1024 * 1024,
        cache_fallback_any: fallbackAny,
      });
      onToast?.(t("common.saved"), "ok");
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
    setBanner(null);
    try {
      await api.cacheClear({ scope });
      onToast?.(t("cache.cleared"), "ok");
      await load();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const confirmClearAll = async () => {
    setBusy("clear-all");
    setBanner(null);
    try {
      await api.cacheClear({ all: true });
      setClearAllOpen(false);
      onToast?.(t("cache.cleared"), "ok");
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
            <ExtFormRow label={t("cache.budgetMb")}>
              <ExtTextField
                type="number"
                min={1}
                inputMode="numeric"
                mono
                value={budgetMb}
                aria-invalid={parsedBudgetMb === null}
                onChange={(e) => setBudgetMb(e.target.value)}
                aria-label={t("cache.budgetMb")}
              />
            </ExtFormRow>
          </div>
          <ExtButton
            variant="primary"
            busy={busy === "policy"}
            disabled={parsedBudgetMb === null}
            onClick={() => void savePolicy()}
          >
            {t("common.save")}
          </ExtButton>
        </div>
        <ExtSettingRow title={t("cache.fallbackAny")} hint={t("cache.fallbackAnyHint")}>
          <ExtSwitch
            checked={fallbackAny}
            onChange={setFallbackAny}
            label={t("cache.fallbackAny")}
          />
        </ExtSettingRow>
      </div>

      {initialLoading && !serviceOffline && stats === null ? (
        <ExtSkeletonPanel variant="table" rows={3} />
      ) : (
        <div className="ms-card">
          <div className="ms-table-wrap">
            <ExtDataTable
              columns={scopeColumns}
              rows={sortedScopes}
              getRowId={(s) => s.scope}
              sort={scopeSort}
              onSortChange={setScopeSort}
              hideHeaderWhenEmpty
              rowActionsReveal="hover"
              empty={<ExtEmptyState summary={t("common.empty")} />}
              rowActions={(s) => (
                <ExtButton
                  size="sm"
                  icon="trash"
                  variant="danger"
                  busy={busy === `clear:${s.scope}`}
                  onClick={() => void clearScope(s.scope)}
                >
                  {t("cache.clearScope")}
                </ExtButton>
              )}
            />
          </div>
        </div>
      )}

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
