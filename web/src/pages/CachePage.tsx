import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Button,
  FeedbackBanner,
  IconRefresh,
  IconTrash,
  NumberStepper,
  SettingGroup,
  SettingRow,
  StateBlock,
  Switch,
  confirmAction,
  feedbackStore,
  formatBytes,
  resolveError,
  toast,
} from "@shared/design-system";
import { api } from "../api";
import type { ManagerLocale } from "../i18n";
import {
  aggregateCacheScopes,
  buildCacheClearTarget,
  CACHE_BUDGET_MAX_MIB,
  CACHE_BUDGET_MIN_MIB,
  validateCacheBudgetMiB,
  type AggregatedCacheRow,
} from "../cache-view";
import { formatCount, formatPercent, hitRate, llmApi, relativeTime } from "../llm-api";
import type { CacheStatsResponse, ChannelView } from "../llm-types";
import type { RouteId, StatusResponse } from "../types";
import { IconDatabase } from "@shared/design-system";
import { DataTable, type Column } from "../ui/data-table";
import {
  EmptyState,
  IconButton,
  Meter,
  PageHeader,
  Section,
  Skeleton,
  StatusDot,
  Tag,
} from "../ui/primitives";

const MiB = 1024 * 1024;
const NEAR_FULL = 0.85;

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
  const [channels, setChannels] = useState<ChannelView[] | null>(data.channels ?? null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [clearing, setClearing] = useState<string | null>(null);
  const [fallback, setFallback] = useState<boolean>(data.cache_fallback_any ?? data.settings.cache_fallback_any ?? true);
  const [fallbackError, setFallbackError] = useState<string | null>(null);
  const savedBudgetMiB = Math.round((stats?.budget_bytes || data.settings.cache_budget_bytes || 512 * MiB) / MiB);
  const [budgetMiB, setBudgetMiB] = useState<number>(savedBudgetMiB);
  const [savingBudget, setSavingBudget] = useState(false);
  const [budgetError, setBudgetError] = useState<string | null>(null);

  const load = async (options?: { silent?: boolean }) => {
    setRefreshing(true);
    try {
      const [s, ch] = await Promise.all([
        llmApi.cacheStats({ silent: options?.silent }),
        llmApi.listChannels({ silent: options?.silent }).catch(() => null),
      ]);
      setStats(s);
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

  const totals = useMemo(() => {
    const t = { entries: 0, hits: 0, misses: 0 };
    for (const r of rows) {
      t.entries += r.entries;
      t.hits += r.hits;
      t.misses += r.misses;
    }
    return t;
  }, [rows]);

  const clearRow = async (row: AggregatedCacheRow) => {
    const what = row.model ? `${row.routeName} · ${row.modelLabel}` : row.routeName;
    const ok = await confirmAction({
      title: en ? "Clear this cache?" : "清理这部分缓存？",
      message: en
        ? `${formatCount(row.entries, en)} cached translations from ${what} will be removed.`
        : `「${what}」的 ${formatCount(row.entries, en)} 条缓存译文会被删除。`,
      danger: true,
      confirmLabel: en ? "Clear" : "清理",
      lang,
    });
    if (!ok) return;
    setClearing(row.key);
    try {
      await llmApi.clearCache(buildCacheClearTarget(row));
      feedbackStore.clearBanner("cache");
      await Promise.all([load(), onRefresh()]);
      toast(en ? "Cache cleared." : "已清理。", "success", { dedupeKey: "cache:clear" });
    } catch (err) {
      feedbackStore.setBanner("cache", {
        tone: "error",
        message: `${what}：${resolveError(err, lang).message}`,
      });
    } finally {
      setClearing(null);
    }
  };

  const clearAll = async () => {
    const ok = await confirmAction({
      title: en ? "Clear all cached translations?" : "清空全部缓存译文？",
      message: en
        ? "Every model translation is removed and disk space is reclaimed. Dictionaries and your own revisions are kept."
        : "所有模型译文都会删除，并释放磁盘空间。词库和你的人工修订会保留。",
      danger: true,
      confirmLabel: en ? "Clear all" : "全部清空",
      lang,
    });
    if (!ok) return;
    setClearing("*");
    try {
      await llmApi.clearCache({ all: true });
      feedbackStore.clearBanner("cache");
      await Promise.all([load(), onRefresh()]);
      toast(en ? "All cached translations cleared." : "缓存译文已全部清空。", "success", {
        dedupeKey: "cache:clear",
      });
    } catch (err) {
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
      toast(
        next
          ? en
            ? "Fallback cache enabled."
            : "已开启跨模型回退命中旧译文。"
          : en
            ? "Fallback cache disabled."
            : "已关闭跨模型回退命中旧译文。",
        "success",
        { dedupeKey: "cache:fallback" },
      );
    } catch (err) {
      setFallback(!next);
      setFallbackError(resolveError(err, lang).message);
    }
  };

  const saveBudget = async () => {
    const check = validateCacheBudgetMiB(budgetMiB);
    if (!check.valid) {
      setBudgetError(
        en
          ? `Cache limit must be between ${CACHE_BUDGET_MIN_MIB} and ${CACHE_BUDGET_MAX_MIB} MiB.`
          : `缓存上限需在 ${CACHE_BUDGET_MIN_MIB}–${CACHE_BUDGET_MAX_MIB} MiB 之间。`,
      );
      return;
    }
    setBudgetError(null);
    setSavingBudget(true);
    try {
      await api("/api/v1/settings", { cache_budget_bytes: check.mib * MiB });
      prevSavedBudgetRef.current = check.mib;
      setBudgetMiB(check.mib);
      await Promise.all([onRefresh(), load()]);
      toast(en ? "Cache limit saved." : "缓存上限已保存。", "success", {
        dedupeKey: "cache:budget",
      });
    } catch (err) {
      setBudgetError(resolveError(err, lang).message);
    } finally {
      setSavingBudget(false);
    }
  };

  const columns: Column<AggregatedCacheRow>[] = [
    {
      key: "route",
      header: en ? "Route / model" : "路由 / 模型",
      render: (r) => (
        <span class="ch-scope-name">
          <span style={{ display: "inline-flex", alignItems: "center", gap: "8px", minWidth: 0, maxWidth: "100%" }}>
            <span class="ui-truncate" style={{ fontWeight: 500 }} title={r.routeName}>
              {r.routeName}
            </span>
            {!r.routeKnown ? <Tag title={r.scopes.join("\n")}>{en ? "fallback only" : "仅回退"}</Tag> : null}
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", minWidth: 0, maxWidth: "100%" }}>
            <span class="ui-truncate ui-mono ui-muted" title={r.scopes.join("\n")}>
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
    { key: "entries", header: en ? "Entries" : "条目", align: "end", width: "96px", render: (r) => formatCount(r.entries, en) },
    { key: "bytes", header: en ? "Size" : "占用", align: "end", width: "96px", render: (r) => formatBytes(r.bytes, lang) },
    {
      key: "rate",
      header: en ? "Hit rate" : "命中率",
      align: "end",
      width: "136px",
      render: (r) => {
        const rate = hitRate(r.hits, r.misses);
        return (
          <span class="ch-rate" title={en ? `${r.hits} hits · ${r.misses} misses` : `命中 ${r.hits} · 未命中 ${r.misses}`}>
            <span class={rate === null ? "ui-muted" : undefined}>{formatPercent(rate, en)}</span>
            {rate !== null ? (
              <span class="ch-rate-bar" aria-hidden="true">
                <span style={{ width: `${Math.round(rate * 100)}%` }} />
              </span>
            ) : null}
          </span>
        );
      },
    },
    {
      key: "actions",
      header: <span class="ui-sr-only">{en ? "Actions" : "操作"}</span>,
      align: "end",
      width: "64px",
      render: (r) => (
        <IconButton
          label={en ? `Clear ${r.routeName}${r.model ? ` · ${r.modelLabel}` : ""}` : `清理${r.routeName}${r.model ? ` · ${r.modelLabel}` : ""}`}
          icon={<IconTrash size={15} />}
          tone="danger"
          busy={clearing === r.key}
          disabled={Boolean(clearing)}
          onClick={() => void clearRow(r)}
        />
      ),
    },
  ];

  const used = stats?.used_bytes ?? 0;
  const budget = stats?.budget_bytes ?? 0;
  const ratio = budget > 0 ? used / budget : 0;
  const overall = hitRate(totals.hits, totals.misses);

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
            <Button
              size="sm"
              variant="danger"
              icon={<IconTrash size={14} />}
              disabled={!rows.length || Boolean(clearing)}
              busy={clearing === "*"}
              onClick={() => void clearAll()}
            >
              {en ? "Clear all" : "全部清空"}
            </Button>
          </>
        }
      />

      <FeedbackBanner scope="cache" lang={lang} />

      {loadError && !stats ? (
        <StateBlock kind="failed" title={en ? "Could not read the cache" : "读取缓存失败"} message={loadError} onRetry={() => void load()} lang={lang} />
      ) : (
        <>
          <Section>
            {!stats ? (
              <div class="ch-budget" aria-busy="true">
                <div class="ui-skeleton-bar" style={{ width: "180px", height: "24px" }} />
                <div class="ui-skeleton-bar" style={{ width: "100%", height: "6px" }} />
                <div class="ui-skeleton-bar" style={{ width: "260px" }} />
              </div>
            ) : (
              <div class="ch-budget">
                <div class="ch-budget-head">
                  <div class="ch-budget-used">
                    {formatBytes(used, lang)}
                    <small>
                      {en ? "of" : "/"} {formatBytes(budget, lang)}
                      {budget ? ` · ${Math.round(ratio * 100)}%` : ""}
                    </small>
                  </div>
                  {ratio >= NEAR_FULL ? (
                    <StatusDot tone="warn">
                      {en ? "Nearly full: the least recently used entries go first" : "快满了：最久没用到的译文会先被淘汰"}
                    </StatusDot>
                  ) : used === 0 ? (
                    <StatusDot tone="off">{en ? "Empty" : "空"}</StatusDot>
                  ) : (
                    <StatusDot tone="ok">{en ? "Plenty of room" : "空间充足"}</StatusDot>
                  )}
                </div>
                <Meter value={used} max={budget} warnAt={NEAR_FULL} label={en ? "Cache usage" : "缓存占用"} />
                <div class="ch-budget-stats">
                  <span>
                    {en ? "Entries" : "条目"}
                    <strong>{formatCount(totals.entries, en)}</strong>
                  </span>
                  <span>
                    {en ? "Hit rate" : "命中率"}
                    <strong>{formatPercent(overall, en)}</strong>
                  </span>
                  <span>
                    {en ? "Lookups" : "查询"}
                    <strong>{formatCount(totals.hits + totals.misses, en)}</strong>
                  </span>
                  <span title={stats.since}>
                    {en ? "Counting since" : "统计起点"}
                    <strong>{relativeTime(stats.since, en)}</strong>
                  </span>
                </div>
              </div>
            )}
          </Section>

          <Section
            title={en ? "By route and model" : "按路由和模型"}
            description={en ? "Hit counts reset when mistral restarts." : "命中次数从 mistral 本次启动开始统计。"}
            flush
          >
            {!stats ? (
              <Skeleton rows={4} height={44} label={en ? "Loading cache" : "正在加载缓存"} />
            ) : rows.length ? (
              <DataTable
                columns={columns}
                rows={rows}
                rowKey={(r) => r.key}
                label={en ? "Cache by route" : "按路由的缓存"}
                fixedLayout
                maxHeight="420px"
                wrapClassName="ch-table-wrap"
              />
            ) : (
              <EmptyState
                icon={<IconDatabase size={20} />}
                title={en ? "Nothing cached yet" : "还没有缓存的译文"}
                action={
                  <Button size="sm" variant="primary" onClick={() => onNavigate("translate")}>
                    {en ? "Translate something" : "去翻译"}
                  </Button>
                }
              >
                {en
                  ? "Translated paragraphs are kept here automatically, so the same text is instant next time."
                  : "翻译过的段落会自动存在这里，下次遇到同样的原文立刻就有结果。"}
              </EmptyState>
            )}
          </Section>

          <SettingGroup title={en ? "Behavior" : "缓存策略"}>
            <SettingRow
              title={en ? "Reuse translations from other models" : "换模型时回退命中旧译文"}
              description={
                fallbackError ? (
                  <span class="ui-field-note" data-tone="error" role="alert" style={{ display: "block", marginTop: "4px" }}>
                    {fallbackError}
                  </span>
                ) : en ? (
                  "When nothing in the current route has the text cached, use a translation any other model left for the same text. Turn off to only trust the current route."
                ) : (
                  "当前路由都没缓存时，借用其它模型或渠道对同一原文留下的译文。关掉后只认当前路由的缓存。"
                )
              }
            >
              <Switch checked={fallback} onChange={(v) => void saveFallback(v)} />
            </SettingRow>
            <SettingRow
              title={en ? "Cache limit" : "缓存上限"}
              description={
                budgetError ? (
                  <span class="ui-field-note" data-tone="error" role="alert" style={{ display: "block", marginTop: "4px" }}>
                    {budgetError}
                  </span>
                ) : en ? (
                  "Past this size, the least recently used model translations are removed. Dictionaries and revisions never are."
                ) : (
                  "超过后先淘汰最久没用到的模型译文；词库和人工修订不会被淘汰。"
                )
              }
              controlWidth="medium"
            >
              <NumberStepper
                en={en}
                name={en ? "Cache limit" : "缓存上限"}
                unit="MiB"
                min={CACHE_BUDGET_MIN_MIB}
                max={CACHE_BUDGET_MAX_MIB}
                step={32}
                value={budgetMiB}
                onValueInput={(v) => {
                  setBudgetError(null);
                  const trimmed = String(v ?? "").trim();
                  setBudgetMiB(trimmed === "" ? NaN : Number(trimmed));
                }}
              />
              {budgetMiB !== savedBudgetMiB ? (
                <Button size="sm" variant="primary" busy={savingBudget} onClick={() => void saveBudget()}>
                  {en ? "Save" : "保存"}
                </Button>
              ) : null}
            </SettingRow>
          </SettingGroup>
        </>
      )}
    </section>
  );
}
