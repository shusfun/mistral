import { useEffect, useState } from "preact/hooks";
import {
  Badge,
  Button,
  DataList,
  FeedbackBanner,
  IconTrash,
  MetricGrid,
  SettingGroup,
  SettingRow,
  TextInput,
  confirmAction,
  formatBytes,
  formatDuration,
  runTracked,
  toast,
  useFeedbackStore,
  type UiLang,
} from "@shared/design-system";
import type { TraceEvent } from "../types";
import { resolvePageError } from "../inpage/errors-lite";
import { runTracedUiOp, scopedRpc } from "./rpc";
import type { LegacyBrowserCacheView, TracePage } from "./types";

const EVENT_LABELS_ZH: Record<string, string> = {
  "operation.start": "操作开始",
  "operation.end": "操作完成",
  "operation.cancel": "操作取消",
  "ui.start": "界面操作开始",
  "ui.end": "界面操作结束",
  "cache.start": "批量缓存与词库查询",
  "cache.end": "批量查询返回",
  "batch.translate.start": "发起流式翻译",
  "batch.complete": "流式翻译完成",
  "scan.start": "网页段落扫描",
  "scan.end": "网页扫描完成",
  "render.end": "段落回填完成",
  "pdf.translate.start": "PDF 段落翻译开始",
  "pdf.translate.end": "PDF 段落翻译完成",
  "capabilities.fetch": "能力探测",
};

const OUTCOME_LABELS_ZH: Record<string, string> = {
  started: "进行中",
  success: "成功",
  failed: "失败",
  cancelled: "已取消",
  fallback: "已降级回退",
  paused: "已暂停",
};

function localizeEvent(ev: string, en: boolean): string {
  if (en) return ev;
  return EVENT_LABELS_ZH[ev] || ev;
}

function localizeOutcome(outcome: string | undefined, en: boolean): string {
  if (!outcome) return en ? "recorded" : "已记录";
  if (en) return outcome;
  return OUTCOME_LABELS_ZH[outcome] || outcome;
}

function outcomeTone(
  outcome?: string,
): "neutral" | "success" | "error" | "info" {
  if (outcome === "failed") return "error";
  if (outcome === "success") return "success";
  if (outcome === "fallback" || outcome === "paused") return "info";
  return "neutral";
}

const PAGE_SIZE = 200;

export function DiagnosticSection({ lang }: { lang: UiLang }) {
  const store = useFeedbackStore();
  const en = lang === "en";

  const [traceIdFilter, setTraceIdFilter] = useState("");
  const [batchIdFilter, setBatchIdFilter] = useState("");
  const [offset, setOffset] = useState(0);
  const [pageData, setPageData] = useState<TracePage | null>(null);
  const [legacyCache, setLegacyCache] = useState<LegacyBrowserCacheView | null>(
    null,
  );

  const loadPage = async (targetOffset: number) => {
    const data = await runTracedUiOp("trace-read", (t) =>
      scopedRpc(t).send<TracePage>("TRACE_READ", {
        traceId: traceIdFilter.trim(),
        batchId: batchIdFilter.trim(),
        limit: PAGE_SIZE,
        offset: targetOffset,
      }),
    );
    setPageData(data);
    setOffset(targetOffset);
    return data;
  };

  const loadLegacyStatus = async () => {
    const s = await runTracedUiOp("legacy-cache-status", (t) =>
      scopedRpc(t).send<LegacyBrowserCacheView>("LEGACY_CACHE_STATUS"),
    );
    setLegacyCache(s);
  };

  useEffect(() => {
    void runTracked({ key: "diag:load", scope: "diagnostic", lang }, async () => {
      await Promise.all([loadPage(0), loadLegacyStatus()]);
    });
  }, []);

  const handleClearLegacyCache = async () => {
    const ok = await confirmAction({
      title: en ? "Clear Legacy Browser Cache" : "清理旧版浏览器遗留缓存",
      message: en
        ? "Remove legacy browser OPFS SQLite files and obsolete v3 local storage keys? Active cache in mistral manager is unaffected."
        : "确定清理旧版留在浏览器内的 OPFS 数据库文件与废弃存储项吗？mistral 管理器中的现用缓存与词库不受影响。",
      danger: true,
      lang,
    });
    if (!ok) return;
    await runTracked(
      { key: "diag:legacy-clear", scope: "diagnostic", lang },
      async () => {
        await runTracedUiOp("legacy-cache-clear", (t) =>
          scopedRpc(t).send("LEGACY_CACHE_CLEAR"),
        );
        await loadLegacyStatus();
        toast(
          en ? "Legacy browser cache cleared." : "已清理浏览器内的旧版遗留缓存。",
          "success",
        );
      },
    );
  };

  const handleExport = () =>
    runTracked({ key: "diag:export", scope: "diagnostic", lang }, async () => {
      // Read traces in bounded pages instead of loading the entire store into memory at once (E-16).
      const collected: TraceEvent[] = [];
      await runTracedUiOp("trace-export", async (t) => {
        const rpc = scopedRpc(t);
        let pageOffset = 0;
        const maxPages = 250;
        for (let p = 0; p < maxPages; p++) {
          const page = await rpc.send<TracePage>("TRACE_READ", {
            traceId: traceIdFilter.trim(),
            batchId: batchIdFilter.trim(),
            limit: PAGE_SIZE,
            offset: pageOffset,
          });
          collected.push(...(page.events || []));
          if (!page.hasMore || !(page.events?.length)) break;
          pageOffset += PAGE_SIZE;
        }
      });
      const blob = new Blob(
        [JSON.stringify({ events: collected }, null, 2)],
        {
          type: "application/json",
        },
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `qingyi-traces-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      toast(
        en
          ? `Exported ${collected.length} redacted trace record(s).`
          : `已导出 ${collected.length} 条脱敏诊断记录。`,
        "success",
      );
    });

  const handleClear = async () => {
    const ok = await confirmAction({
      message: en
        ? "Clear all local diagnostic records?"
        : "确定清空扩展内的诊断记录吗？",
      danger: true,
      lang,
    });
    if (!ok) return;
    await runTracked(
      { key: "diag:clear", scope: "diagnostic", lang },
      async () => {
        await runTracedUiOp("trace-clear", (t) =>
          scopedRpc(t).send("TRACE_CLEAR"),
        );
        await loadPage(0);
        toast(en ? "Diagnostics cleared." : "已清空诊断记录。", "success");
      },
    );
  };

  // Display newest records first (E-20).
  const events: TraceEvent[] = [...(pageData?.events || [])].sort(
    (a, b) => (b.time || 0) - (a.time || 0),
  );
  const rangeStart = events.length > 0 ? offset + 1 : 0;
  const rangeEnd = offset + events.length;
  const hasLegacy =
    Boolean(legacyCache?.hasOpfsCache) ||
    (legacyCache?.legacyStorageKeys?.length || 0) > 0;

  return (
    <section class="page panel">
      <FeedbackBanner scope="diagnostic" lang={lang} />

      <SettingGroup
        title={en ? "Legacy Browser Cache Cleanup" : "旧版浏览器缓存清理"}
      >
        <SettingRow
          title={
            hasLegacy
              ? en
                ? "Legacy browser cache detected"
                : "检测到旧版浏览器本地缓存残留"
              : en
                ? "No legacy browser cache remaining"
                : "无旧版浏览器缓存残留"
          }
          description={
            hasLegacy
              ? en
                ? `OPFS: ${formatBytes(legacyCache?.opfsBytes || 0)} · Legacy keys: ${legacyCache?.legacyStorageKeys.length || 0}`
                : `浏览器私有 OPFS 占用 ${formatBytes(legacyCache?.opfsBytes || 0)}，旧配置键 ${legacyCache?.legacyStorageKeys.length || 0} 项`
              : en
                ? "Persistent cache and dictionaries now live solely in the mistral manager."
                : "现用缓存、词库与修订已统一存放在 mistral 管理器数据目录。"
          }
        >
          {hasLegacy ? (
            <Button
              size="sm"
              variant="danger"
              icon={<IconTrash size={13} />}
              busy={store.isBusy("diag:legacy-clear")}
              onClick={() => void handleClearLegacyCache()}
            >
              {en ? "Clean Legacy Cache" : "清理旧版缓存"}
            </Button>
          ) : (
            <Badge tone="success">{en ? "None" : "无残留"}</Badge>
          )}
        </SettingRow>
      </SettingGroup>

      <SettingGroup
        title={en ? "Trace Diagnostics" : "操作链路诊断（不含原文与密钥）"}
        actions={
          <div class="actions" style={{ margin: 0 }}>
            <Button
              size="sm"
              busy={store.isBusy("diag:load")}
              onClick={() =>
                void runTracked(
                  { key: "diag:load", scope: "diagnostic", lang },
                  () => loadPage(0),
                )
              }
            >
              {en ? "Query" : "查询"}
            </Button>
            <Button
              size="sm"
              busy={store.isBusy("diag:export")}
              onClick={handleExport}
            >
              {en ? "Export JSON" : "导出 JSON"}
            </Button>
            <Button
              size="sm"
              variant="danger"
              busy={store.isBusy("diag:clear")}
              onClick={() => void handleClear()}
            >
              {en ? "Clear" : "清空"}
            </Button>
          </div>
        }
      >
        <div class="grid" style={{ padding: "var(--space-3)" }}>
          <TextInput
            label={en ? "Trace ID (traceId)" : "追踪 ID（traceId）"}
            value={traceIdFilter}
            onValueInput={(v) => setTraceIdFilter(v)}
            placeholder={
              en ? "Filter by 32-hex traceId" : "按 32 位追踪 ID 过滤"
            }
          />
          <TextInput
            label={en ? "Batch ID (batchId)" : "批次 ID（batchId）"}
            value={batchIdFilter}
            onValueInput={(v) => setBatchIdFilter(v)}
            placeholder={en ? "Filter by batchId" : "按批次 ID 过滤"}
          />
        </div>

        <MetricGrid
          items={[
            {
              label: en ? "Showing" : "当前页记录",
              value: String(events.length),
            },
            {
              label: en ? "Buffered" : "待写缓冲",
              value: String(pageData?.stats.pending ?? 0),
            },
            {
              label: en ? "Submitted" : "累计写入",
              value: formatBytes(
                pageData?.stats.diagnosticSubmittedBytes ?? 0,
              ),
            },
          ]}
        />

        <DataList
          items={events}
          getKey={(ev, idx) => `${ev.traceId}-${ev.spanId}-${idx}`}
          emptyMessage={en ? "No trace events recorded." : "暂无诊断记录。"}
          lang={lang}
          renderItem={(ev) => {
            const localizedReason = ev.reason
              ? resolvePageError(ev.reason, lang).message
              : "";
            const parts = [
              ev.time
                ? new Date(ev.time).toLocaleTimeString(en ? "en-US" : "zh-CN", {
                    hour12: false,
                  })
                : "",
              en
                ? `trace ${ev.traceId.slice(0, 12)}`
                : `追踪 ${ev.traceId.slice(0, 12)}`,
              ev.durationMs !== undefined
                ? formatDuration(ev.durationMs, lang)
                : "",
              ev.items !== undefined
                ? en
                  ? `${ev.items} seg`
                  : `${ev.items} 段`
                : "",
              ev.hits !== undefined
                ? en
                  ? `cache ${ev.hits}`
                  : `缓存 ${ev.hits}`
                : "",
              localizedReason,
            ].filter(Boolean);
            return (
              <div
                class="qy-trace-line"
                title={[...parts, ev.reason ? `(${ev.reason})` : ""]
                  .filter(Boolean)
                  .join(" · ")}
              >
                <strong style={{ flexShrink: 0 }}>
                  {localizeEvent(ev.event, en)}
                </strong>
                <span class="qy-trace-meta">{parts.join(" · ")}</span>
                <Badge tone={outcomeTone(ev.outcome)}>
                  {localizeOutcome(ev.outcome, en)}
                </Badge>
              </div>
            );
          }}
        />

        {offset > 0 || pageData?.hasMore ? (
          <div class="actions" style={{ padding: "var(--space-3)", alignItems: "center" }}>
            <Button
              size="sm"
              disabled={offset === 0}
              onClick={() => void loadPage(Math.max(0, offset - PAGE_SIZE))}
            >
              {en ? "Newer" : "上一页（较新）"}
            </Button>
            <Button
              size="sm"
              disabled={!pageData?.hasMore}
              onClick={() => void loadPage(offset + PAGE_SIZE)}
            >
              {en ? "Older" : "下一页（较旧）"}
            </Button>
            <span class="muted" style={{ fontSize: "var(--font-xs)" }}>
              {en
                ? `Records ${rangeStart}–${rangeEnd}`
                : `第 ${rangeStart}–${rangeEnd} 条（最新在前）`}
            </span>
          </div>
        ) : null}
      </SettingGroup>
    </section>
  );
}
