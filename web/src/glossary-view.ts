export type GlossarySourceFilter = "all" | "manual" | "auto" | "seed" | "pending" | "keep_original";

export interface GlossaryEntryView {
  id: number;
  en: string;
  en_norm: string;
  target_lang: string;
  translation: string;
  keep_original: boolean;
  source: "manual" | "auto" | "seed";
  status: "active" | "pending" | "rejected";
  confidence: number;
  examples: string[];
  inconsistent_translations?: string[];
  created_at: number;
  updated_at: number;
}

export interface GlossaryCountsView {
  total: number;
  active: number;
  pending: number;
  manual: number;
  auto: number;
  seed: number;
  keep_original: number;
}

export interface GlossaryCurateConfigView {
  enabled: boolean;
  channel_id?: string;
  model?: string;
  frequency: "daily" | "interval" | "manual";
  interval_hours: number;
  schedule_mode: "idle" | "window";
  window_start: string;
  window_end: string;
  daily_call_limit: number;
  auto_adopt_mode: "auto" | "high_confidence" | "all_pending";
  confidence_min?: number;
}

export interface CurateModelOptionView {
  channel_id: string;
  channel_label: string;
  model: string;
  label: string;
  is_default?: boolean;
}

export interface GlossaryCurateScheduleView {
  next_run_at?: string;
  last_skip_reason?: string;
  last_skip_at?: string;
}

export interface GlossaryCurateStateView {
  last_cache_created_at: number;
  last_run_at: number;
  daily_day: string;
  daily_calls: number;
  total_runs: number;
  next_run_at?: string;
  last_skip_reason?: string;
  last_skip_at?: string;
}

export interface GlossaryBatchView {
  id: string;
  operation_id?: string;
  target_lang: string;
  added_count: number;
  updated_count: number;
  pending_count: number;
  rejected_count: number;
  calls_used: number;
  status: "done" | "undone" | "skipped" | "failed";
  reason?: string;
  channel_id?: string;
  channel_label?: string;
  model?: string;
  created_at: number;
  undone_at?: number;
}

export interface ProtectedTermsLimits {
  max_items: number;
  max_bytes: number;
}

export const DEFAULT_PROTECTED_TERMS_LIMITS: ProtectedTermsLimits = {
  max_items: 500,
  max_bytes: 64,
};

export interface GlossaryListResponse {
  target_lang: string;
  entries: GlossaryEntryView[];
  counts: GlossaryCountsView;
  limit: number;
  /** 展示用去重视图（已剔除术语表 keep_original 同词），禁作整表回写基底。 */
  protected_terms: string[];
  /** 全局保留原文完整列表，整表回写 POST /api/v1/settings 时必须以此为基底。 */
  protected_terms_global?: string[];
  protected_terms_limits?: ProtectedTermsLimits;
  curate_config: GlossaryCurateConfigView;
  curate_state: GlossaryCurateStateView;
  curate_schedule?: GlossaryCurateScheduleView;
  curate_models: CurateModelOptionView[];
  batches: GlossaryBatchView[];
}

export const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function filterGlossaryEntries(
  entries: readonly GlossaryEntryView[],
  filter: { source: GlossarySourceFilter; query: string },
): GlossaryEntryView[] {
  const q = (filter.query || "").trim().toLowerCase();
  return entries.filter((e) => {
    if (e.status === "rejected") return false;
    switch (filter.source) {
      case "pending":
        if (e.status !== "pending") return false;
        break;
      case "manual":
      case "auto":
      case "seed":
        if (e.source !== filter.source) return false;
        break;
      case "keep_original":
        if (!e.keep_original) return false;
        break;
      default:
        break;
    }
    if (!q) return true;
    return (
      e.en.toLowerCase().includes(q) ||
      (e.translation || "").toLowerCase().includes(q)
    );
  });
}

export function cleanGlossaryExampleText(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/__QY\d+__/g, " ")
    .replace(/\s+/g, " ")
    .replace(/ ([.,:;?!)\]])/g, "$1")
    .replace(/\( /g, "(")
    .trim();
}

export function formatGlossaryExamples(
  examples: readonly string[] | undefined,
  maxCount = 2,
): string {
  if (!examples || examples.length === 0 || maxCount <= 0) return "";
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of examples) {
    const cleaned = cleanGlossaryExampleText(raw);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= maxCount) break;
  }
  return out.join(" / ");
}

export function paginateItems<T>(
  items: readonly T[],
  page: number,
  pageSize: number,
): {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
} {
  const safeSize = Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : 25;
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / safeSize));
  const rawPage = Number.isFinite(page) ? Math.floor(page) : 1;
  const safePage = Math.min(Math.max(1, rawPage), totalPages);
  if (total === 0) {
    return {
      items: [],
      page: 1,
      pageSize: safeSize,
      total: 0,
      totalPages: 1,
      startIndex: 0,
      endIndex: 0,
    };
  }
  const offset = (safePage - 1) * safeSize;
  const slice = items.slice(offset, offset + safeSize);
  return {
    items: slice,
    page: safePage,
    pageSize: safeSize,
    total,
    totalPages,
    startIndex: offset + 1,
    endIndex: offset + slice.length,
  };
}

export function selectGlossaryPrimaryAction(pendingCount: number): "adopt_all" | "none" {
  return pendingCount > 0 ? "adopt_all" : "none";
}

export function validateGlossaryCurateConfig(
  cfg: Pick<
    GlossaryCurateConfigView,
    | "enabled"
    | "frequency"
    | "interval_hours"
    | "schedule_mode"
    | "window_start"
    | "window_end"
    | "daily_call_limit"
    | "auto_adopt_mode"
  >,
): string | null {
  if (!Number.isFinite(cfg.daily_call_limit) || cfg.daily_call_limit < 0 || cfg.daily_call_limit > 500) {
    return "daily_call_limit";
  }
  if (cfg.frequency === "interval") {
    if (!Number.isFinite(cfg.interval_hours) || cfg.interval_hours < 1 || cfg.interval_hours > 168) {
      return "interval_hours";
    }
  }
  if (cfg.schedule_mode === "window") {
    if (!HHMM_RE.test((cfg.window_start || "").trim()) || !HHMM_RE.test((cfg.window_end || "").trim())) {
      return "window";
    }
  }
  return null;
}

export function formatGlossarySourceLabel(
  source: GlossaryEntryView["source"],
  en: boolean,
): string {
  switch (source) {
    case "manual":
      return en ? "Manual" : "手动";
    case "auto":
      return en ? "Auto" : "自动";
    case "seed":
      return en ? "Imported" : "导入";
  }
}

export function formatCurateModelValue(channelId?: string, model?: string): string {
  if (!channelId) return "";
  return `${channelId}::${model || ""}`;
}

export function parseCurateModelValue(val: string): { channel_id: string; model: string } {
  if (!val) return { channel_id: "", model: "" };
  const idx = val.indexOf("::");
  if (idx < 0) return { channel_id: val, model: "" };
  return { channel_id: val.slice(0, idx), model: val.slice(idx + 2) };
}

export type CurateSaveStatus = "idle" | "saving" | "saved" | "error";

export function isCurateConfigEqual(
  a: GlossaryCurateConfigView,
  b: GlossaryCurateConfigView,
): boolean {
  return (
    a.enabled === b.enabled &&
    (a.channel_id || "") === (b.channel_id || "") &&
    (a.model || "") === (b.model || "") &&
    a.frequency === b.frequency &&
    a.interval_hours === b.interval_hours &&
    a.schedule_mode === b.schedule_mode &&
    (a.window_start || "") === (b.window_start || "") &&
    (a.window_end || "") === (b.window_end || "") &&
    a.daily_call_limit === b.daily_call_limit &&
    a.auto_adopt_mode === b.auto_adopt_mode &&
    (a.confidence_min ?? null) === (b.confidence_min ?? null)
  );
}

export function formatCurateSaveStatus(status: CurateSaveStatus, en: boolean): string {
  switch (status) {
    case "saving":
      return en ? "Saving…" : "保存中…";
    case "saved":
      return en ? "Auto-saved" : "已自动保存";
    case "error":
      return en ? "Save failed" : "保存失败";
    default:
      return "";
  }
}

/**
 * 解析术语整理「测试」目标渠道与模型：
 * 用户明确选了 channel_id 时，绝不回退拼入其他渠道的默认模型；仅跟随默认渠道时才使用全局默认。
 */
export function resolveCurateTestTarget(
  curateCfg: Pick<GlossaryCurateConfigView, "channel_id" | "model">,
  curateModels: readonly CurateModelOptionView[] | undefined,
): { channelId: string; model: string } {
  const models = curateModels || [];
  const chosenChannel = (curateCfg.channel_id || "").trim();
  const chosenModel = (curateCfg.model || "").trim();
  if (chosenChannel) {
    if (chosenModel) {
      return { channelId: chosenChannel, model: chosenModel };
    }
    const ownDefault = models.find(
      (m) => m.channel_id === chosenChannel && m.is_default && (m.model || "").trim(),
    );
    const ownFirst = models.find((m) => m.channel_id === chosenChannel && (m.model || "").trim());
    return {
      channelId: chosenChannel,
      model: (ownDefault?.model || ownFirst?.model || "").trim(),
    };
  }
  const defaultOption = models.find((m) => m.is_default) || models[0] || null;
  if (!defaultOption) {
    return { channelId: "", model: "" };
  }
  return {
    channelId: (defaultOption.channel_id || "").trim(),
    model: (defaultOption.model || "").trim(),
  };
}

export function formatCurateBatchModel(batch: GlossaryBatchView): string {
  const channelLabel = (batch.channel_label || "").trim();
  const model = (batch.model || "").trim();
  if (channelLabel && model) return `${channelLabel} · ${model}`;
  if (model) return model;
  return "";
}

export function formatCurateSkipReason(reason: string | undefined, en: boolean): string {
  const key = (reason || "").trim();
  const map: Record<string, [string, string]> = {
    not_due: ["未到下次间隔", "Not due yet"],
    busy: ["当前有翻译任务进行中", "Translation in progress"],
    no_new_cloud_cache: ["暂无新增云端译文", "No new cloud cache"],
    no_new_cache: ["无新缓存，无需整理", "No new cache entries"],
    daily_limit_reached: ["已达今日调用上限", "Daily call limit reached"],
    curate_model_unavailable: ["整理模型不可用", "Curation model unavailable"],
    no_candidates: ["未发现新的高频候选术语", "No new candidate terms"],
    no_pending: ["没有待确认术语", "No pending terms"],
    no_active_auto: ["没有可清洗的自动术语", "No auto terms to audit"],
    outside_window: ["不在指定运行时段", "Outside scheduled window"],
    disabled: ["定时整理已关闭", "Scheduled curation disabled"],
    manual_only: ["设为仅手动整理", "Manual only"],
    manual_mode: ["设为仅手动整理", "Manual only"],
  };
  const pair = map[key];
  if (pair) return en ? pair[1] : pair[0];
  return key || (en ? "Unknown" : "未知");
}

export function formatCurateBatchSummary(
  batch: GlossaryBatchView,
  en: boolean,
): { tone: "error" | "warn" | "muted" | "ok"; text: string } {
  if (batch.status === "failed") {
    const detail = (batch.reason || "").trim() || (en ? "Unknown error" : "未知错误");
    return {
      tone: "error",
      text: en ? `Curation failed: ${detail}` : `整理失败：${detail}`,
    };
  }
  if (batch.status === "skipped") {
    const msg = formatCurateSkipReason(batch.reason, en);
    return {
      tone: "warn",
      text: en ? `Skipped: ${msg}` : `已跳过：${msg}`,
    };
  }
  if (batch.status === "undone") {
    return {
      tone: "muted",
      text: en ? "Undone" : "已撤销",
    };
  }
  if (batch.status === "done" && batch.reason === "audit_active") {
    if (batch.updated_count > 0 || batch.rejected_count > 0) {
      return {
        tone: "ok",
        text: en
          ? `AI audited active terms: updated ${batch.updated_count}, removed ${batch.rejected_count}, ${batch.calls_used} call(s)`
          : `AI 清洗已生效术语：修订 ${batch.updated_count} 条、清理脏词 ${batch.rejected_count} 条、用掉 ${batch.calls_used} 次调用`,
      };
    }
    return {
      tone: "ok",
      text: en
        ? `AI audited active terms: no noisy terms found, ${batch.calls_used} call(s)`
        : `AI 清洗已生效术语：未发现脏词、用掉 ${batch.calls_used} 次调用`,
    };
  }
  if (
    batch.status === "done" &&
    batch.rejected_count > 0 &&
    (batch.added_count > 0 || batch.updated_count > 0)
  ) {
    const adopted = batch.added_count + batch.updated_count;
    return {
      tone: "ok",
      text: en
        ? `AI adopted ${adopted}, rejected ${batch.rejected_count}, ${batch.calls_used} call(s)`
        : `AI 自动采纳 ${adopted} 条、驳回杂词 ${batch.rejected_count} 条、用掉 ${batch.calls_used} 次调用`,
    };
  }
  if (
    batch.status === "done" &&
    batch.rejected_count > 0 &&
    batch.added_count === 0 &&
    batch.updated_count === 0 &&
    batch.pending_count === 0 &&
    batch.calls_used === 0
  ) {
    return {
      tone: "ok",
      text: en
        ? `Rejected ${batch.rejected_count} pending term(s)`
        : `已驳回 ${batch.rejected_count} 条待确认`,
    };
  }
  return {
    tone: "ok",
    text: en
      ? `Added ${batch.added_count}, updated ${batch.updated_count}, pending ${batch.pending_count}, ${batch.calls_used} call(s)`
      : `新增 ${batch.added_count} 条、修改 ${batch.updated_count} 条、待确认 ${batch.pending_count} 条、用掉 ${batch.calls_used} 次调用`,
  };
}

/** 构造导入种子词条请求体：JSON 数组自动补上 target_lang 并包装为 { target_lang, entries }。 */
export function buildGlossaryImportPayload(
  rawText: string,
  targetLang: string,
): Record<string, unknown> {
  const text = (rawText || "").trim();
  const lang = (targetLang || "").trim() || "zh-CN";
  if (text.startsWith("[")) {
    const parsed = JSON.parse(text);
    return { target_lang: lang, entries: parsed };
  }
  if (text.startsWith("{")) {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return {
      ...parsed,
      target_lang:
        typeof parsed?.target_lang === "string" && parsed.target_lang.trim()
          ? parsed.target_lang
          : lang,
    };
  }
  return {
    target_lang: lang,
    format: "text",
    text,
  };
}

/** 关闭「保留原文」开关时：译名为空绝不回填英文并立即保存，而是切入行内编辑态。 */
export function resolveKeepOriginalToggleOff(
  entry: Pick<GlossaryEntryView, "translation">,
): { save: boolean; enterInlineEdit: boolean } {
  if (!(entry.translation || "").trim()) {
    return { save: false, enterInlineEdit: true };
  }
  return { save: true, enterInlineEdit: false };
}

export type ProtectedTermsOp =
  | { type: "add"; term: string }
  | { type: "remove"; term: string };

export type NextProtectedTermsResult =
  | { terms: string[] }
  | { error: string; code: "empty" | "newline" | "too_long" | "duplicate" | "limit" | "missing" };

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** 基于全局原表（protected_terms_global）组装下一份整表，区分大小写并校验上限。 */
export function nextProtectedTerms(
  globalTerms: readonly string[],
  op: ProtectedTermsOp,
  limits: ProtectedTermsLimits = DEFAULT_PROTECTED_TERMS_LIMITS,
  en = false,
): NextProtectedTermsResult {
  const maxItems = limits.max_items > 0 ? limits.max_items : DEFAULT_PROTECTED_TERMS_LIMITS.max_items;
  const maxBytes = limits.max_bytes > 0 ? limits.max_bytes : DEFAULT_PROTECTED_TERMS_LIMITS.max_bytes;
  if (op.type === "remove") {
    const idx = globalTerms.indexOf(op.term);
    if (idx < 0) {
      return {
        code: "missing",
        error: en ? "Term not found." : "未找到该保留词。",
      };
    }
    const next = globalTerms.slice();
    next.splice(idx, 1);
    return { terms: next };
  }
  const term = (op.term || "").trim();
  if (!term) {
    return { code: "empty", error: en ? "Enter a term." : "请输入要保留的词。" };
  }
  if (/[\r\n]/.test(term)) {
    return { code: "newline", error: en ? "Line breaks are not allowed." : "不能包含换行符。" };
  }
  if (utf8ByteLength(term) > maxBytes) {
    return {
      code: "too_long",
      error: en
        ? `Exceeds ${maxBytes} bytes and would be dropped by the server.`
        : `超过 ${maxBytes} 字节，服务端会丢弃`,
    };
  }
  if (globalTerms.includes(term)) {
    return {
      code: "duplicate",
      error: en ? "Already in the list (case-sensitive)." : "已存在（区分大小写）",
    };
  }
  if (globalTerms.length >= maxItems) {
    return {
      code: "limit",
      error: en ? `Maximum ${maxItems} terms reached.` : `已达上限 ${maxItems} 个`,
    };
  }
  return { terms: [...globalTerms, term] };
}
