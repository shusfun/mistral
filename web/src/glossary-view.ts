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
  auto_adopt_mode: "high_confidence" | "all_pending";
  confidence_min?: number;
}

export interface CurateModelOptionView {
  channel_id: string;
  channel_label: string;
  model: string;
  label: string;
  is_default?: boolean;
}

export interface GlossaryCurateStateView {
  last_cache_created_at: number;
  last_run_at: number;
  daily_day: string;
  daily_calls: number;
  total_runs: number;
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
  created_at: number;
  undone_at?: number;
}

export interface GlossaryListResponse {
  target_lang: string;
  entries: GlossaryEntryView[];
  counts: GlossaryCountsView;
  limit: number;
  protected_terms: string[];
  curate_config: GlossaryCurateConfigView;
  curate_state: GlossaryCurateStateView;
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
      return en ? "Seed" : "种子";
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
