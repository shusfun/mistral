import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Button,
  FeedbackBanner,
  IconDatabase,
  IconRefresh,
  IconTrash,
  feedbackStore,
  resolveError,
  toast,
} from "@shared/design-system";
import { formatCount } from "@shared/design-system/format";
import { api } from "../api";
import {
  aggregateCacheScopes,
  buildCacheClearTarget,
  CACHE_BUDGET_MAX_MIB,
  CACHE_BUDGET_MIN_MIB,
  validateCacheBudgetMiB,
  type AggregatedCacheRow,
} from "../cache-view";
import type { ManagerLocale } from "../i18n";
import { llmApi } from "../llm-api";
import type { CacheStatsResponse, ChannelView } from "../llm-types";
import type { LiveSnapshot, RouteId, StatusResponse } from "../types";
import { DangerConfirm } from "../ui/danger-confirm";
import { DataTable, type Column } from "../ui/data-table";
import { FaultBanner } from "../ui/fault-banner";
import { Menu, type MenuItem } from "../ui/overlays";
import { EmptyState, IconButton, PageHeader, Section, Skeleton, Tag } from "../ui/primitives";
import { useSavedHint } from "../ui/saved-hint";
import { CacheMetrics } from "./cache/CacheMetrics";
import { CachePolicySection } from "./cache/CachePolicySection";
import {
  buildClearAllConfirmCopy,
  buildClearRowTarget,
  cacheHitSummary,
  formatCacheBytes,
  formatCacheLastWritten,
  formatScopeLookupText,
} from "./cache/model";
import "./cache/cache-page.css";

const MiB = 1024 * 1024;

export function CachePage({
  data,
  locale,
  active = true,
  onRefresh,
  onNavigate,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
  active?: boolean;
  onRefresh: () => Promise<void>;
  onNavigate: (route: RouteId) => void;
}) {
  const en = locale === "en-US";
  const lang = en ? "en" : "zh-CN";
  const [stats, setStats] = useState<CacheStatsResponse | null>(null);
  const [live, setLive] = useState<LiveSnapshot | null>(null);
  const [channels, setChannels] = useState<ChannelView[] | null>(data.channels ?? null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [clearing, setClearing] = useState<string | null>(null);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [confirmAllOpen, setConfirmAllOpen] = useState(false);
  const [confirmRow, setConfirmRow] = useState<AggregatedCacheRow | null>(null);
  const [fallback, setFallback] = useState<boolean>(
    data.cache_fallback_any ?? data.settings.cache_fallback_any ?? true,
  );
  const [fallbackError, setFallbackError] = useState<string | null>(null);
  const [fallbackSavedToken, markFallbackSaved] = useSavedHint();

  const savedBudgetMiB = Math.round(
    (stats?.budget_bytes || data.settings.cache_budget_bytes || 512 * MiB) / MiB,
  );
  const [budgetMiB, setBudgetMiB] = useState<number>(savedBudgetMiB);
  const [savingBudget, setSavingBudget] = useState(false);
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [budgetSavedToken, markBudgetSaved] = useSavedHint();

  const load = async (options?: { silent?: boolean }) => {
    setRefreshing(true);
    try {
      const [s, ch, liveSnap] = await Promise.all([
        llmApi.cacheStats({ silent: options?.silent }),
        llmApi.listChannels({ silent: options?.silent }).catch(() => null),
        api<LiveSnapshot>("/api/v1/overview/live", undefined, { silent: true }).catch(() => null),
      ]);
      setStats(s);
      setLive(liveSnap);
      if (ch) {
        setChannels(ch.channels);
        if (typeof ch.cache_fallback_any === "boolean") setFallback(ch.cache_fallback_any);
      }
      setLoadError(null);
    } catch (err) {
      setLoadError(resolveError(err, lang).message);
    } finally {
      setRefreshing(false);
    }
  };

  const prevActiveRef = useRef(active);
  const prevSavedBudgetRef = useRef(savedBudgetMiB);
  const savingBudgetRef = useRef(false);

  useEffect(() => {
    void load({ silent: true });
  }, []);

  useEffect(() => {
    if (!prevActiveRef.current && active) {
      void load({ silent: true });
    }
    prevActiveRef.current = active;
  }, [active]);

  useEffect(() => {
    setBudgetMiB((prev) => (prev === prevSavedBudgetRef.current ? savedBudgetMiB : prev));
    prevSavedBudgetRef.current = savedBudgetMiB;
  }, [savedBudgetMiB]);

  const rows = useMemo<AggregatedCacheRow[]>(() => {
    if (!stats) return [];
    return aggregateCacheScopes(stats.scopes, channels, en);
  }, [stats, channels, en]);

  useEffect(() => {
    if (expandedKey && !rows.some((r) => r.key === expandedKey)) {
      setExpandedKey(null);
    }
  }, [rows, expandedKey]);

  const totalEntries = useMemo(() => rows.reduce((sum, r) => sum + r.entries, 0), [rows]);
  const hitSummary = useMemo(() => cacheHitSummary(live), [live]);

  const executeClearRow = async (row: AggregatedCacheRow) => {
    const what = row.model ? `${row.routeName} · ${row.modelLabel}` : row.routeName;
    setClearing(row.key);
    try {
      await llmApi.clearCache(buildCacheClearTarget(row));
      setConfirmRow(null);
      if (expandedKey === row.key) setExpandedKey(null);
      feedbackStore.clearBanner("cache");
      await Promise.all([load(), onRefresh()]);
      toast(en ? "Cache cleared." : "已清空。", "success", { dedupeKey: "cache:clear" });
    } catch (err) {
      setConfirmRow(null);
      feedbackStore.setBanner("cache", {
        tone: "error",
        message: `${what}：${resolveError(err, lang).message}`,
      });
    } finally {
      setClearing(null);
    }
  };

  const executeClearAll = async () => {
    setClearing("*");
    try {
      await llmApi.clearCache({ all: true });
      setConfirmAllOpen(false);
      setExpandedKey(null);
      feedbackStore.clearBanner("cache");
      await Promise.all([load(), onRefresh()]);
      toast(en ? "All cached translations cleared." : "缓存译文已全部清空。", "success", {
        dedupeKey: "cache:clear",
      });
    } catch (err) {
      setConfirmAllOpen(false);
      feedbackStore.setBanner("cache", {
        tone: "error",
        message: resolveError(err, lang).message,
      });
    } finally {
      setClearing(null);
    }
  };

  const saveFallback = async (next: boolean) => {
    setFallbackError(null);
    setFallback(next);
    try {
      await llmApi.setCacheFallback(next);
      markFallbackSaved();
    } catch (err) {
      setFallback(!next);
      setFallbackError(resolveError(err, lang).message);
    }
  };

  const commitBudget = async (rawValue: number) => {
    if (savingBudgetRef.current) return;
    const check = validateCacheBudgetMiB(rawValue);
    if (!check.valid) {
      setBudgetError(
        en
          ? `Cache limit must be between ${CACHE_BUDGET_MIN_MIB} and ${CACHE_BUDGET_MAX_MIB} MiB.`
          : `缓存上限需在 ${CACHE_BUDGET_MIN_MIB}–${CACHE_BUDGET_MAX_MIB} MiB 之间。`,
      );
      return;
    }
    if (check.mib === prevSavedBudgetRef.current) {
      setBudgetError(null);
      if (budgetMiB !== check.mib) setBudgetMiB(check.mib);
      return;
    }
    setBudgetError(null);
    savingBudgetRef.current = true;
    setSavingBudget(true);
    try {
      await api("/api/v1/settings", { cache_budget_bytes: check.mib * MiB });
      prevSavedBudgetRef.current = check.mib;
      setBudgetMiB(check.mib);
      markBudgetSaved();
      await Promise.all([onRefresh(), load({ silent: true })]);
    } catch (err) {
      setBudgetError(resolveError(err, lang).message);
    } finally {
      savingBudgetRef.current = false;
      setSavingBudget(false);
    }
  };

  const columns: Column<AggregatedCacheRow>[] = [
    {
      key: "channel",
      header: en ? "Channel · model" : "渠道 · 模型",
      priority: "primary",
      render: (r) => (
        <span class="ch-scope-name">
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "8px",
              minWidth: 0,
              maxWidth: "100%",
            }}
          >
            <span class="ui-truncate" style={{ fontWeight: 500 }} title={r.routeName}>
              {r.routeName}
            </span>
            {!r.routeKnown ? (
              <Tag title={r.scopes.join("\n")}>{en ? "fallback only" : "仅回退"}</Tag>
            ) : null}
          </span>
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              minWidth: 0,
              maxWidth: "100%",
            }}
          >
            <span class="ui-truncate ui-mono ui-muted" title={r.modelLabel}>
              {r.modelLabel}
            </span>
            {r.scopeCount > 1 ? (
              <Tag title={r.scopes.join("\n")}>
                {en ? `${r.scopeCount} versions` : `含 ${r.scopeCount} 个缓存版本`}
              </Tag>
            ) : null}
          </span>
        </span>
      ),
    },
    {
      key: "entries",
      header: en ? "Segments" : "段数",
      align: "end",
      width: "88px",
      priority: "secondary",
      render: (r) => formatCount(r.entries, lang),
    },
    {
      key: "bytes",
      header: en ? "Size" : "占用",
      align: "end",
      width: "96px",
      priority: "secondary",
      render: (r) => formatCacheBytes(r.bytes, lang),
    },
    {
      key: "hits",
      header: en ? "Store lookup hits" : "存储查询命中",
      align: "end",
      width: "176px",
      priority: "primary",
      render: (r) => {
        const lookup = formatScopeLookupText(r.hits, r.misses, lang);
        return (
          <span class={lookup.ratio === null ? "ch-lookup-cell ui-muted" : "ch-lookup-cell"} title={lookup.title}>
            {lookup.text}
          </span>
        );
      },
    },
  ];

  const rowMenu = (r: AggregatedCacheRow): MenuItem[] => [
    {
      key: "details",
      label:
        expandedKey === r.key
          ? en
            ? "Hide details"
            : "收起详情"
          : en
            ? "View details"
            : "查看详情",
      onSelect: () => setExpandedKey((prev) => (prev === r.key ? null : r.key)),
    },
    {
      key: "clear",
      label: en ? "Clear this row" : "清空这一行",
      icon: <IconTrash size={14} />,
      danger: true,
      disabled: Boolean(clearing),
      onSelect: () => setConfirmRow(r),
    },
  ];

  const used = stats?.used_bytes ?? 0;
  const budget = stats?.budget_bytes ?? 0;
  const clearAllCopy = buildClearAllConfirmCopy(totalEntries, used, lang);

  return (
    <section class="panel mg-section">
      <PageHeader
        title={en ? "Cache" : "缓存"}
        description={
          en
            ? "Model translations are cached per channel and model. Repeated text is answered from here without calling a model."
            : "模型译文按渠道和模型分开缓存，同样的原文再出现时直接取用，不再调用模型。"
        }
        actions={
          <>
            <IconButton
              label={en ? "Refresh" : "刷新"}
              icon={<IconRefresh size={15} />}
              busy={refreshing && Boolean(stats)}
              onClick={() => void load()}
            />
            <Menu
              label={en ? "More actions" : "更多操作"}
              items={[
                {
                  key: "clear-all",
                  label: en ? "Clear all cache" : "清空全部缓存",
                  icon: <IconTrash size={14} />,
                  danger: true,
                  disabled: !stats || !rows.length || Boolean(clearing),
                  onSelect: () => setConfirmAllOpen(true),
                },
              ]}
            />
          </>
        }
      />

      <FeedbackBanner scope="cache" lang={lang} />

      {loadError && !stats ? (
        <FaultBanner
          reason={en ? "Could not read cache data" : "读取缓存失败"}
          impact={loadError}
          action={{ label: en ? "Retry" : "重试", onClick: () => void load() }}
          lang={lang}
        />
      ) : (
        <>
          <Section bare>
            <CacheMetrics
              loading={!stats}
              usedBytes={used}
              budgetBytes={budget}
              totalEntries={totalEntries}
              rowCount={rows.length}
              hitSummary={hitSummary}
              en={en}
              lang={lang}
            />
          </Section>

          <Section
            title={en ? "By channel and model" : "按渠道和模型"}
            description={
              en
                ? "Page hit rate uses translations since start. The table below shows per-channel store lookup hits."
                : "上方命中率按自启动以来的翻译段计算；下表仅展示各渠道的存储查询命中明细。"
            }
            flush
          >
            {!stats ? (
              <Skeleton rows={4} height={44} label={en ? "Loading cache" : "正在加载缓存"} />
            ) : rows.length ? (
              <DataTable
                columns={columns}
                rows={rows}
                rowKey={(r) => r.key}
                label={en ? "Cache by channel and model" : "按渠道和模型的缓存"}
                fixedLayout
                maxHeight="420px"
                wrapClassName="ch-table-wrap"
                rowMenu={rowMenu}
                isExpanded={(r) => r.key === expandedKey}
                renderExpanded={(r) => {
                  const lookup = formatScopeLookupText(r.hits, r.misses, lang);
                  const lastWritten = formatCacheLastWritten(r.last_written_at, lang);
                  return (
                    <div class="ch-detail-panel">
                      <div class="ch-detail-item">
                        <span class="ch-detail-label">{en ? "Store lookup hits" : "存储查询命中"}</span>
                        <span class="ch-detail-value" title={lookup.title}>
                          {lookup.detail}
                        </span>
                      </div>
                      <div class="ch-detail-item">
                        <span class="ch-detail-label">{en ? "Last written" : "最近写入"}</span>
                        <span
                          class={lastWritten.missing ? "ch-detail-value ui-muted" : "ch-detail-value"}
                          title={lastWritten.title}
                        >
                          {lastWritten.text}
                        </span>
                      </div>
                      <div class="ch-detail-item ch-detail-scopes">
                        <span class="ch-detail-label">{en ? "Cache scopes" : "缓存范围标识"}</span>
                        <div class="ch-detail-scope-list ui-mono">
                          {r.scopes.map((scope) => (
                            <span key={scope}>{scope}</span>
                          ))}
                        </div>
                      </div>
                    </div>
                  );
                }}
              />
            ) : (
              <EmptyState
                icon={<IconDatabase size={20} />}
                title={en ? "Nothing cached yet" : "还没有缓存的译文"}
                action={
                  <Button size="sm" variant="primary" onClick={() => onNavigate("translate")}>
                    {en ? "Go translate" : "去翻译"}
                  </Button>
                }
              >
                {en
                  ? "Translated paragraphs are kept here automatically, so the same text is instant next time."
                  : "翻译过的段落会自动存在这里，下次遇到同样的原文立刻就有结果。"}
              </EmptyState>
            )}
          </Section>

          <CachePolicySection
            en={en}
            lang={lang}
            fallback={fallback}
            fallbackError={fallbackError}
            fallbackSavedToken={fallbackSavedToken}
            onToggleFallback={(next) => void saveFallback(next)}
            budgetMiB={budgetMiB}
            budgetError={budgetError}
            budgetSavedToken={budgetSavedToken}
            savingBudget={savingBudget}
            onBudgetDraftChange={(raw) => {
              setBudgetError(null);
              const trimmed = String(raw ?? "").trim();
              setBudgetMiB(trimmed === "" ? NaN : Number(trimmed));
            }}
            onBudgetCommit={(rawValue) => void commitBudget(rawValue)}
          />
        </>
      )}

      <DangerConfirm
        open={confirmAllOpen}
        level="bulk"
        title={clearAllCopy.title}
        confirmLabel={clearAllCopy.confirmLabel}
        count={clearAllCopy.count}
        footprint={clearAllCopy.footprint}
        detail={clearAllCopy.message}
        recoverable={false}
        busy={clearing === "*"}
        lang={lang}
        onCancel={() => setConfirmAllOpen(false)}
        onConfirm={() => void executeClearAll()}
      />

      <DangerConfirm
        open={Boolean(confirmRow)}
        level="single"
        title={en ? "Clear this cache row" : "清空这一行缓存"}
        confirmLabel={en ? "Clear" : "清空"}
        target={
          confirmRow
            ? buildClearRowTarget(
                confirmRow.routeName,
                confirmRow.model,
                confirmRow.modelLabel,
                confirmRow.entries,
                lang,
              )
            : undefined
        }
        footprint={confirmRow ? formatCacheBytes(confirmRow.bytes, lang) : undefined}
        recoverable={false}
        busy={Boolean(confirmRow && clearing === confirmRow.key)}
        lang={lang}
        onCancel={() => setConfirmRow(null)}
        onConfirm={() => {
          if (confirmRow) void executeClearRow(confirmRow);
        }}
      />
    </section>
  );
}
