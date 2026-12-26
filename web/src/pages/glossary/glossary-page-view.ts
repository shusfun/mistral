import { formatAbsolute, formatRelative } from "@shared/design-system/format";
import sharedRules from "@shared/translation-rules.json";
import {
  formatCurateBatchSummary,
  formatCurateSkipReason,
  type GlossaryBatchView,
  type GlossaryEntryView,
} from "../../glossary-view";
import { formatOperationStep, isGlossaryCurateSkippedStep } from "../../operation-labels";
import type { OperationItem, StatusResponse } from "../../types";
import type { TableFilter } from "../../ui/data-table-model";
import type { StatusState } from "../../ui/status-text";

export type GlossaryTabKey = "terms" | "revisions" | "packs" | "curate";

export interface RevisionItem {
  key: string;
  source: string;
  translation: string;
  source_lang: string;
  target_lang: string;
  domain: string;
  revision: number;
  created_at: number;
}

export interface GlossaryImportEntry {
  en: string;
  translation: string;
  keep_original?: boolean;
}

export type GlossaryImportParseResult =
  | { payload: { target_lang: string; entries: GlossaryImportEntry[] }; count: number }
  | { error: string };

const VALID_TABS: ReadonlySet<string> = new Set(["terms", "revisions", "packs", "curate"]);

export function resolveGlossaryTab(subPath: string): GlossaryTabKey {
  const first = (subPath || "").trim().split("/").filter(Boolean)[0] || "";
  if (VALID_TABS.has(first)) {
    return first as GlossaryTabKey;
  }
  return "terms";
}

export function getStatusPendingGlossary(data: StatusResponse): number {
  const ext = data as StatusResponse & { glossary?: { pending?: number } };
  const n = ext.glossary?.pending;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 排除已驳回词条，将待确认词条排在最前，其余保持原相对顺序。 */
export function sortGlossaryRows(entries: readonly GlossaryEntryView[]): GlossaryEntryView[] {
  const pending: GlossaryEntryView[] = [];
  const rest: GlossaryEntryView[] = [];
  for (const e of entries) {
    if (e.status === "rejected") continue;
    if (e.status === "pending") {
      pending.push(e);
    } else {
      rest.push(e);
    }
  }
  return [...pending, ...rest];
}

/** 将语言代码解析为可读名称，读 shared/translation-rules.json，匹配不到原样返回。 */
export function targetLangLabel(code: string, lang: string = "zh-CN"): string {
  const trimmed = (code || "").trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  const en = (lang || "").toLowerCase().startsWith("en");
  const exact = sharedRules.targetLanguages.find((item) => item.code.toLowerCase() === lower);
  if (exact) return en ? exact.enLabel : exact.zhLabel;
  const primary = lower.split("-")[0];
  const byPrimary = sharedRules.targetLanguages.find(
    (item) => item.code.toLowerCase().split("-")[0] === primary,
  );
  if (byPrimary) return en ? byPrimary.enLabel : byPrimary.zhLabel;
  return trimmed;
}

export function buildTermsFilters(en: boolean): TableFilter<GlossaryEntryView>[] {
  return [
    { key: "pending", label: en ? "Pending" : "待确认", test: (e) => e.status === "pending" },
    { key: "keep_original", label: en ? "Keep original" : "保留原文", title: en ? "Can overlap with sources" : "可与来源重叠", test: (e) => e.keep_original },
    { key: "manual", label: en ? "Manual" : "手动", test: (e) => e.source === "manual" },
    { key: "auto", label: en ? "Auto" : "自动", test: (e) => e.source === "auto" },
    { key: "seed", label: en ? "Imported" : "导入", test: (e) => e.source === "seed" },
  ];
}

export function parseSelectedIds(keys: Iterable<string>): number[] {
  const out: number[] = [];
  for (const k of keys) {
    const n = Number(k);
    if (Number.isFinite(n) && n > 0) out.push(n);
  }
  return out;
}

export {
  computeTermsColumnWidths,
  getTermsFixedColumnWidths,
  remainingSelection,
  type TermsFixedColumnWidths,
} from "./terms-table-model";

export function countVisibleGlossaryRows(entries: readonly GlossaryEntryView[]): {
  total: number;
  pending: number;
  keepOriginal: number;
  manual: number;
  auto: number;
  seed: number;
  autoActive: number;
} {
  let total = 0;
  let pending = 0;
  let keepOriginal = 0;
  let manual = 0;
  let auto = 0;
  let seed = 0;
  let autoActive = 0;
  for (const e of entries) {
    if (e.status === "rejected") continue;
    total += 1;
    if (e.status === "pending") pending += 1;
    if (e.keep_original) keepOriginal += 1;
    if (e.source === "manual") manual += 1;
    if (e.source === "auto") {
      auto += 1;
      if (e.status === "active") autoActive += 1;
    }
    if (e.source === "seed") seed += 1;
  }
  return { total, pending, keepOriginal, manual, auto, seed, autoActive };
}

export function formatGlossaryStatusText(
  entry: Pick<GlossaryEntryView, "status" | "confidence">,
  en: boolean,
): { state: "ok" | "attention"; label: string } {
  if (entry.status === "pending") {
    const pct = Math.round((Number.isFinite(entry.confidence) ? entry.confidence : 0) * 100);
    return {
      state: "attention",
      label: en ? `Pending · AI ${pct}%` : `待确认 · AI 把握 ${pct}%`,
    };
  }
  return {
    state: "ok",
    label: en ? "Active" : "生效中",
  };
}

/** RFC 4180 CSV 解析：支持双引号包裹、单元格内逗号与转义双引号 ""、空行。 */
export function parseCsvRecords(input: string): { rows: string[][] } | { error: string } {
  const text = (input || "").replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      if (field.length > 0) {
        return { error: "CSV 格式错误：引号前有多余字符。" };
      }
      inQuotes = true;
      i += 1;
    } else if (ch === ",") {
      row.push(field);
      field = "";
      i += 1;
    } else if (ch === "\r" || ch === "\n") {
      row.push(field);
      field = "";
      if (row.some((cell) => cell.trim() !== "")) {
        rows.push(row);
      }
      row = [];
      if (ch === "\r" && text[i + 1] === "\n") {
        i += 2;
      } else {
        i += 1;
      }
    } else {
      field += ch;
      i += 1;
    }
  }

  if (inQuotes) {
    return { error: "CSV 格式错误：存在未闭合的双引号。" };
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== "")) {
    rows.push(row);
  }
  return { rows };
}

function parseKeepOriginalCell(raw: string | undefined): boolean {
  const v = (raw || "").trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes" || v === "y" || v === "保留原文";
}

export function parseGlossaryImportFile(
  rawText: string,
  format: "csv" | "json",
  targetLang: string,
  en = false,
): GlossaryImportParseResult {
  const lang = (targetLang || "").trim() || "zh-CN";
  const text = (rawText || "").replace(/^\uFEFF/, "").trim();
  if (!text) {
    return { error: en ? "Import content is empty." : "导入内容不能为空。" };
  }

  if (format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { error: en ? "Invalid JSON format." : "JSON 格式无效，请检查语法。" };
    }
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)
        ? (parsed as { entries: unknown[] }).entries
        : null;
    if (!list) {
      return {
        error: en
          ? 'Expected a JSON array like [{"en":"contract","translation":"契约"}].'
          : 'JSON 必须是数组格式，例如 [{"en":"contract","translation":"契约"}]。',
      };
    }
    const entries: GlossaryImportEntry[] = [];
    for (let idx = 0; idx < list.length; idx += 1) {
      const item = list[idx];
      if (!item || typeof item !== "object") {
        return {
          error: en ? `Row ${idx + 1} is not an object.` : `第 ${idx + 1} 项不是有效的对象。`,
        };
      }
      const rec = item as Record<string, unknown>;
      const term = typeof rec.en === "string" ? rec.en.trim() : "";
      const keep = Boolean(rec.keep_original);
      const trans = typeof rec.translation === "string" ? rec.translation.trim() : "";
      if (!term) {
        return {
          error: en ? `Row ${idx + 1} is missing "en".` : `第 ${idx + 1} 项缺少英文术语 en。`,
        };
      }
      if (!keep && !trans) {
        return {
          error: en
            ? `Row ${idx + 1} ("${term}") needs translation or keep_original=true.`
            : `第 ${idx + 1} 项「${term}」缺少译名，或请设 keep_original 为 true。`,
        };
      }
      entries.push({ en: term, translation: keep ? "" : trans, keep_original: keep });
    }
    if (entries.length === 0) {
      return { error: en ? "No glossary entries found." : "未解析到任何术语条目。" };
    }
    return { payload: { target_lang: lang, entries }, count: entries.length };
  }

  const csvRes = parseCsvRecords(text);
  if ("error" in csvRes) {
    return { error: en ? "Invalid CSV format (check quotes)." : csvRes.error };
  }
  const rows = csvRes.rows;
  if (rows.length === 0) {
    return { error: en ? "No rows found in CSV." : "CSV 中没有有效行。" };
  }
  const firstRow = rows[0].map((c) => c.trim().toLowerCase());
  const hasHeader = firstRow.includes("en") && (firstRow.includes("translation") || firstRow.includes("keep_original"));
  const enIdx = hasHeader ? firstRow.indexOf("en") : 0;
  const transIdx = hasHeader ? firstRow.indexOf("translation") : 1;
  const keepIdx = hasHeader ? firstRow.indexOf("keep_original") : 2;
  const start = hasHeader ? 1 : 0;

  const entries: GlossaryImportEntry[] = [];
  for (let r = start; r < rows.length; r += 1) {
    const cols = rows[r];
    const term = (cols[enIdx] ?? "").trim();
    const rawTrans = transIdx >= 0 ? (cols[transIdx] ?? "").trim() : "";
    const keep =
      (keepIdx >= 0 && parseKeepOriginalCell(cols[keepIdx])) ||
      rawTrans === "保留原文" ||
      rawTrans.toLowerCase() === "keep_original";
    if (!term) {
      return {
        error: en ? `CSV line ${r + 1} is missing term (en).` : `第 ${r + 1} 行缺少英文术语 en。`,
      };
    }
    if (!keep && !rawTrans) {
      return {
        error: en
          ? `CSV line ${r + 1} ("${term}") needs translation or keep_original=true.`
          : `第 ${r + 1} 行「${term}」缺少译名，或请将 keep_original 设为 true。`,
      };
    }
    entries.push({ en: term, translation: keep ? "" : rawTrans, keep_original: keep });
  }
  if (entries.length === 0) {
    return { error: en ? "No data rows after CSV header." : "表头之后没有有效数据行。" };
  }
  return { payload: { target_lang: lang, entries }, count: entries.length };
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

export function formatGlossaryExportCsv(entries: readonly GlossaryEntryView[]): string {
  const lines = ["en,translation,keep_original"];
  for (const e of entries) {
    if (e.status === "rejected") continue;
    lines.push(
      [
        escapeCsvCell(e.en),
        escapeCsvCell(e.keep_original ? "" : e.translation || ""),
        e.keep_original ? "true" : "false",
      ].join(","),
    );
  }
  return lines.join("\n") + "\n";
}

export function formatGlossaryExportJson(entries: readonly GlossaryEntryView[]): string {
  const out = entries
    .filter((e) => e.status !== "rejected")
    .map((e) => ({
      en: e.en,
      translation: e.keep_original ? "" : e.translation || "",
      keep_original: Boolean(e.keep_original),
    }));
  return JSON.stringify(out, null, 2) + "\n";
}

export function formatRevisionDomainLabel(domain: string, en: boolean): string {
  const d = (domain || "").trim();
  if (!d || d === "*") {
    return en ? "All websites" : "所有网站";
  }
  return d;
}

export function validateRevisionInput(
  input: { source: string; translation: string },
  en: boolean,
): { source?: string; translation?: string } {
  const src = (input.source || "").trim();
  const dst = (input.translation || "").trim();
  const err: { source?: string; translation?: string } = {};
  if (!src) err.source = en ? "Source text is required." : "请填写原文。";
  if (!dst) err.translation = en ? "Preferred translation is required." : "请填写固定译文。";
  return err;
}

export function buildRevisionPayload(
  input: { source: string; translation: string; domain: string },
  targetLang: string,
) {
  return {
    source: input.source.trim(),
    translation: input.translation.trim(),
    source_lang: "auto",
    target_lang: targetLang || "zh-CN",
    domain: input.domain.trim() || "*",
  };
}

export function resolveGlossaryHeaderAction(
  tab: GlossaryTabKey,
  en: boolean,
  options?: { packsEmpty?: boolean },
): string | null {
  switch (tab) {
    case "terms":
      return en ? "Add term" : "新增术语";
    case "revisions":
      return en ? "Add revision" : "新增修订";
    case "packs":
      if (options?.packsEmpty) return null;
      return en ? "Import pack" : "导入词库包";
    case "curate":
      return null;
  }
}

function formatCurateFrequencyLabel(
  frequency: "daily" | "interval" | "manual",
  intervalHours: number | undefined,
  en: boolean,
): string {
  if (frequency === "daily") {
    return en ? "Daily" : "每天";
  }
  if (frequency === "interval") {
    const hours =
      typeof intervalHours === "number" && Number.isFinite(intervalHours) && intervalHours > 0
        ? Math.floor(intervalHours)
        : null;
    if (hours !== null) {
      return en ? `Every ${hours} h` : `每 ${hours} 小时`;
    }
    return en ? "By interval" : "按间隔";
  }
  return en ? "Manual only" : "仅手动";
}

export function formatCurateScheduleLine(input: {
  enabled: boolean;
  frequency: "daily" | "interval" | "manual";
  intervalHours?: number;
  nextRunAt?: string;
  en: boolean;
  now?: number;
}): { text: string; title?: string } {
  const { enabled, frequency, intervalHours, nextRunAt, en, now } = input;
  const lang = en ? "en" : "zh-CN";
  const condition = en ? "Runs only with new cache" : "只在有新缓存时运行";
  if (!enabled) {
    return { text: en ? "Scheduled curation is off" : "定时整理已关闭" };
  }
  if (frequency === "manual") {
    return { text: en ? "Manual runs only" : "仅手动运行" };
  }
  const freqLabel = formatCurateFrequencyLabel(frequency, intervalHours, en);
  if (!nextRunAt) {
    return { text: `${freqLabel} · ${condition}` };
  }
  const ts = Date.parse(nextRunAt);
  if (!Number.isFinite(ts)) {
    return { text: `${freqLabel} · ${en ? "Next: Unknown" : "下次：未知"} · ${condition}` };
  }
  const refNow = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const abs = formatAbsolute(ts, lang);
  const todayDate = formatAbsolute(refNow, lang, { dateOnly: true });
  const nextLabel = abs.startsWith(`${todayDate} `) ? abs.slice(11, 16) : abs;
  const rel = formatRelative(ts, lang, refNow);
  return {
    text: `${freqLabel} · ${en ? `Next: ${nextLabel}` : `下次：${nextLabel}`} · ${condition}`,
    title: `${rel} · ${formatAbsolute(ts, lang, { withZone: true })}`,
  };
}

/** 最近结果只说一次：跳过/无新内容用灰色 off，失败用 fault，成功用 ok。 */
export function formatCurateLastResult(input: {
  curateOp?: Pick<OperationItem, "state" | "step" | "detail" | "error">;
  lastSkipReason?: string;
  lastSkipAt?: string;
  latestBatch?: GlossaryBatchView | null;
  en: boolean;
}): { state: StatusState; text: string; title?: string } | null {
  const { curateOp, lastSkipReason, lastSkipAt, latestBatch, en } = input;
  const lang = en ? "en" : "zh-CN";

  const formatTimePrefix = (raw: string | number | undefined): { prefix: string; title?: string } => {
    if (!raw) return { prefix: "" };
    const ms = typeof raw === "number" ? (raw < 1e12 ? raw * 1000 : raw) : Date.parse(raw);
    if (!Number.isFinite(ms)) return { prefix: "" };
    const d = new Date(ms);
    const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    return { prefix: `${hhmm} `, title: formatAbsolute(ms, lang, { withZone: true }) };
  };

  if (curateOp && curateOp.state !== "running") {
    if (curateOp.state === "failed") {
      return {
        state: "fault",
        text: en
          ? `Last run failed: ${curateOp.error || curateOp.detail || "Unknown error"}`
          : `最近失败：${curateOp.error || curateOp.detail || "未知错误"}`,
      };
    }
    if (isGlossaryCurateSkippedStep(curateOp.step)) {
      const reason = formatOperationStep(curateOp.step, lang);
      const t = formatTimePrefix(lastSkipAt);
      return {
        state: "off",
        text: en ? `${t.prefix}Skipped: ${reason}` : `${t.prefix}已跳过：${reason}`,
        title: t.title,
      };
    }
  }

  if (latestBatch) {
    const summary = formatCurateBatchSummary(latestBatch, en);
    const t = formatTimePrefix(latestBatch.created_at);
    const state: StatusState =
      summary.tone === "error"
        ? "fault"
        : summary.tone === "warn" || summary.tone === "muted"
          ? "off"
          : "ok";
    return { state, text: `${t.prefix}${summary.text}`, title: t.title };
  }

  if (lastSkipReason) {
    const reason = formatCurateSkipReason(lastSkipReason, en);
    const t = formatTimePrefix(lastSkipAt);
    return {
      state: "off",
      text: en ? `${t.prefix}Skipped: ${reason}` : `${t.prefix}已跳过：${reason}`,
      title: t.title,
    };
  }

  return null;
}

export function isPackFileName(name: string): boolean {
  const lower = (name || "").trim().toLowerCase();
  return lower.endsWith(".jsonl") || lower.endsWith(".gz");
}
