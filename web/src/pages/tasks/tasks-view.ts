import { normalizeUiLang, resolveError } from "@shared/design-system/errors";
import {
  formatBytes,
  formatDuration,
  formatRelative,
  formatRelativeTitle,
} from "@shared/design-system/format";
import { requiredFaultActions, type FaultActionKind } from "../../fault-actions";
import { getDeploymentDisplayName } from "../../deployment-ops";
import { humanizeBackend } from "../../format";
import { formatCurateSkipReason } from "../../glossary-view";
import { canRetryOperation, isRetryableInstallError, routeForOperation } from "../../long-task";
import { humanizeModelName } from "../../model-names";
import {
  formatOcrFailureMessage,
  formatOperationKind,
  formatOperationProgress,
  formatOperationStep,
  formatOperationTitle,
  isGlossaryCurateSkippedStep,
} from "../../operation-labels";
import type { OperationItem, RouteId } from "../../types";
import type { TableFilter } from "../../ui/data-table-model";
import type { StatusState } from "../../ui/status-text";
import { formatVersionLabel } from "../../update-check";

export type TasksTabKey = "tasks" | "logs";
export type LogFilterMode = "matched" | "all";
export const MAX_LOG_LINES = 2000;

export function parseTasksTab(subPath?: string | null): TasksTabKey {
  const cleaned = (subPath || "").trim().toLowerCase().replace(/^\/+/, "");
  return cleaned === "logs" || cleaned.startsWith("logs/") ? "logs" : "tasks";
}

export type TaskFilterBucket = "running" | "failed" | "done" | "skipped" | "cancelled";

export function isFailedTaskState(state?: string | null): boolean {
  return state === "failed" || state === "interrupted";
}

export function isCancelledTaskState(state?: string | null): boolean {
  return state === "cancelled";
}

export function isDoneTaskState(state?: string | null): boolean {
  return state === "success";
}

export function isActiveTaskState(state?: string | null): boolean {
  return state === "running" || state === "pending_restart";
}

export function isSkippedTaskState(op: Pick<OperationItem, "state" | "step">): boolean {
  return op.state === "success" && isGlossaryCurateSkippedStep(op.step);
}

export function taskFilterBucket(
  op: Pick<OperationItem, "state" | "step">,
): TaskFilterBucket | null {
  if (isActiveTaskState(op.state)) return "running";
  if (isFailedTaskState(op.state)) return "failed";
  if (isCancelledTaskState(op.state)) return "cancelled";
  if (isDoneTaskState(op.state)) {
    return isSkippedTaskState(op) ? "skipped" : "done";
  }
  return null;
}

export function buildTaskFilters(
  ops: readonly Pick<OperationItem, "state" | "step">[],
  lang?: string | null,
): TableFilter<OperationItem>[] {
  const en = normalizeUiLang(lang) === "en";
  const hasSkipped = ops.some((op) => taskFilterBucket(op) === "skipped");
  const hasCancelled = ops.some((op) => taskFilterBucket(op) === "cancelled");
  const filters: TableFilter<OperationItem>[] = [
    { key: "running", label: en ? "In progress" : "进行中", test: (op) => taskFilterBucket(op) === "running" },
    { key: "failed", label: en ? "Failed" : "失败", test: (op) => taskFilterBucket(op) === "failed" },
    { key: "done", label: en ? "Completed" : "已完成", test: (op) => taskFilterBucket(op) === "done" },
  ];
  if (hasSkipped) {
    filters.push({
      key: "skipped",
      label: en ? "Skipped" : "已跳过",
      test: (op) => taskFilterBucket(op) === "skipped",
    });
  }
  if (hasCancelled) {
    filters.push({
      key: "cancelled",
      label: en ? "Cancelled" : "已取消",
      test: (op) => taskFilterBucket(op) === "cancelled",
    });
  }
  return filters;
}

export function resolveTasksTabBadge(
  operations: readonly Pick<OperationItem, "state">[],
): { count: number; tone?: "fault" } {
  let failed = 0;
  let running = 0;
  for (const op of operations) {
    if (isFailedTaskState(op.state)) failed += 1;
    else if (op.state === "running") running += 1;
  }
  if (failed > 0) return { count: failed, tone: "fault" };
  return { count: running };
}

function parseMs(value?: string | null): number {
  if (!value || !value.trim()) return Number.NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function operationSortTime(op: Pick<OperationItem, "started_at" | "updated_at">): number {
  const start = parseMs(op.started_at);
  if (Number.isFinite(start)) return start;
  const updated = parseMs(op.updated_at);
  return Number.isFinite(updated) ? updated : 0;
}

export function sortOperationsByStartDesc(operations: readonly OperationItem[]): OperationItem[] {
  return [...operations].sort((a, b) => {
    const diff = operationSortTime(b) - operationSortTime(a);
    if (diff !== 0) return diff;
    const uA = parseMs(a.updated_at);
    const uB = parseMs(b.updated_at);
    return (Number.isFinite(uB) ? uB : 0) - (Number.isFinite(uA) ? uA : 0);
  });
}

function computePercent(op: Pick<OperationItem, "progress" | "total">): number | null {
  const total = Number.isFinite(op.total) && op.total > 0 ? op.total : 0;
  if (total <= 0) return null;
  const progress = Number.isFinite(op.progress) && op.progress > 0 ? op.progress : 0;
  return Math.min(100, Math.round((progress / total) * 100));
}

export function taskStatusView(
  op: Pick<OperationItem, "kind" | "state" | "step" | "progress" | "total">,
  lang?: string | null,
): { state: StatusState; label: string } {
  const en = normalizeUiLang(lang) === "en";
  switch (op.state) {
    case "running": {
      const pct = computePercent(op);
      return {
        state: "active",
        label:
          pct !== null
            ? en
              ? `Running · ${pct}%`
              : `进行中 · ${pct}%`
            : en
              ? "Running"
              : "进行中",
      };
    }
    case "pending_restart":
      return { state: "attention", label: en ? "Pending restart" : "待重启生效" };
    case "failed":
      return { state: "fault", label: en ? "Failed" : "失败" };
    case "interrupted":
      return { state: "attention", label: en ? "Interrupted" : "已中断" };
    case "cancelled":
      return { state: "off", label: en ? "Cancelled" : "已取消" };
    case "success":
      if (isGlossaryCurateSkippedStep(op.step)) {
        return { state: "off", label: en ? "Skipped" : "已跳过" };
      }
      return { state: "ok", label: en ? "Completed" : "已完成" };
    default:
      return { state: "unknown", label: en ? "Unknown" : "未知" };
  }
}

function formatRunningSummary(
  op: Pick<OperationItem, "kind" | "state" | "step" | "progress" | "total">,
  lang?: string | null,
): string {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  const safeProgress = Number.isFinite(op.progress) && op.progress > 0 ? op.progress : 0;
  const safeTotal = Number.isFinite(op.total) && op.total > 0 ? op.total : 0;
  if (safeTotal > 0) {
    if (op.kind === "glossary_curate") {
      return en ? `${safeProgress} / ${safeTotal} batch(es)` : `${safeProgress} / ${safeTotal} 批`;
    }
    if (op.kind === "import" || op.step === "importing") {
      return en ? `${safeProgress} / ${safeTotal} file(s)` : `${safeProgress} / ${safeTotal} 个文件`;
    }
    return `${formatBytes(safeProgress, uiLang)} / ${formatBytes(safeTotal, uiLang)}`;
  }
  const info = formatOperationProgress(op, uiLang);
  if (safeProgress > 0 && info.progressText) {
    return `${info.stepLabel} · ${info.progressText}`;
  }
  return info.stepLabel;
}

function hasDistinctDetail(op: OperationItem, kindLabel: string, title: string): boolean {
  const detail = (op.detail || "").trim();
  if (!detail) return false;
  const clean = detail.replace(/[。.]+$/, "");
  if (!clean) return false;
  if (clean === kindLabel || clean === title) return false;
  if (clean === "已完成" || clean === "Completed") return false;
  if (clean === `${kindLabel}已完成` || clean === `${kindLabel} 已完成`) return false;
  if (op.repository && detail.includes(op.repository)) return false;
  if (op.trace_id && detail.includes(op.trace_id)) return false;
  if (op.asset_id && clean === op.asset_id.trim()) return false;
  return true;
}

export function canRetryTaskOperation(
  op: Pick<OperationItem, "kind" | "state" | "error" | "step" | "prepare" | "asset_kind">,
): boolean {
  if (op.kind === "start" && (op.state === "failed" || op.state === "interrupted")) {
    return isRetryableInstallError(op.error);
  }
  if (!canRetryOperation(op)) return false;
  if (op.kind === "prepare") return Boolean(op.prepare);
  if (op.kind === "install") return Boolean(op.asset_kind);
  return true;
}

function sanitizeNonRetryableSummary(text: string, targetLabel: string, en: boolean): string {
  const { required, forbidden } = requiredFaultActions(text);
  if (forbidden.includes("retry") || !required.includes("retry")) return text;
  if (en) {
    const base = text.replace(/[,;.]?\s*(?:please\s+)?retry\.?/gi, "").trim();
    const target = targetLabel.replace(/^Open\s+/i, "");
    return `${base}${base.endsWith(".") ? "" : "."} Open ${target} to handle this.`;
  }
  const cleaned = text.replace(/：可重试、/g, "：").replace(/[，,、；;：:]?\s*(?:请|可)?重试[。.]?$/g, "").replace(/重试/g, "").replace(/[，,；;：:。]+$/, "").trim();
  const guide = `请点「${targetLabel}」处理。`;
  return cleaned ? `${cleaned}，${guide}` : guide;
}

export function formatTaskSummary(op: OperationItem, lang?: string | null): string {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  if (op.state === "running") return formatRunningSummary(op, uiLang);
  if (op.state === "pending_restart") return formatOperationStep(op.step, uiLang);
  if (op.state === "failed" || op.state === "interrupted") {
    let text = "";
    if (op.error?.trim()) {
      text = op.kind === "ocr_install" ? formatOcrFailureMessage(op.error, uiLang) : resolveError(op.error, uiLang).message;
    } else if (op.state === "interrupted") {
      text = en ? "Interrupted before completion" : "任务已中断";
    } else {
      const kindLabel = formatOperationKind(op.kind, uiLang);
      text = hasDistinctDetail(op, kindLabel, formatOperationTitle(op, uiLang)) ? op.detail!.trim() : en ? "Task failed" : "任务执行失败";
    }
    return canRetryTaskOperation(op) ? text : sanitizeNonRetryableSummary(text, taskTargetDestination(op, uiLang).label, en);
  }
  if (op.state === "cancelled") return en ? "Cancelled" : "已取消";
  if (op.state === "success") {
    if (op.kind === "update" && op.step === "already_current") {
      const version = formatVersionLabel(op.asset_id);
      if (en) return version ? `Already on latest version ${version}` : "Already on latest version";
      return version ? `已是最新版本 ${version}` : "已是最新版本";
    }
    if (isGlossaryCurateSkippedStep(op.step)) return formatCurateSkipReason(op.step, en);
    const kindLabel = formatOperationKind(op.kind, uiLang);
    if (op.kind === "glossary_curate" && hasDistinctDetail(op, kindLabel, formatOperationTitle(op, uiLang))) return op.detail!.trim();
    return en ? "Completed" : "已完成";
  }
  return en ? "Unknown" : "未知";
}

export function formatTaskTitle(
  op: Pick<OperationItem, "kind" | "asset_kind" | "asset_id" | "deployment_id">,
  lang?: string | null,
  defaultModel?: string | null,
): string {
  const en = normalizeUiLang(lang) === "en";
  if (op.kind === "start") {
    const depId = (op.deployment_id || "").trim();
    const assetId = (op.asset_id || "").trim();
    const cleanDefault = (defaultModel || "").trim();
    const kindLabel = formatOperationKind("start", lang);
    if (depId) {
      if (depId === "default" || (cleanDefault && depId === cleanDefault)) {
        return `${kindLabel} · ${getDeploymentDisplayName({ id: depId, default: true }, en)}`;
      }
      const humanDep = humanizeModelName(depId, lang);
      return `${kindLabel} · ${getDeploymentDisplayName({ id: humanDep || depId, default: false }, en)}`;
    }
    if (!assetId || (cleanDefault && assetId === cleanDefault)) {
      return `${kindLabel} · ${getDeploymentDisplayName({ id: "", default: true }, en)}`;
    }
    return `${kindLabel} · ${humanizeModelName(assetId, lang) || assetId}`;
  }
  const title = formatOperationTitle(op, lang);
  // OCR 资产 id（如 rapidocr-ppocrv4）是内部标识，标题只写动作。
  if (op.kind === "ocr_install") return title.split(" · ")[0];
  const rawAssetId = (op.asset_id || op.deployment_id || "").trim();
  if (!rawAssetId || op.kind === "update") return title;
  const human = humanizeModelName(rawAssetId, lang);
  if (!human || human === rawAssetId) return title;
  const suffix = ` · ${rawAssetId}`;
  if (title.endsWith(suffix)) return `${title.slice(0, -suffix.length)} · ${human}`;
  return title.split(rawAssetId).join(human);
}

export function formatTaskBackend(op: Pick<OperationItem, "backend">, lang?: string | null): string {
  return humanizeBackend(op.backend, undefined, lang);
}

export function shouldShowTaskBackend(op: Pick<OperationItem, "kind" | "asset_kind" | "backend">): boolean {
  return Boolean((op.backend || "").trim());
}

export function formatTaskSubtitle(op: OperationItem, statusLabel: string, lang?: string | null): string {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  const summary = taskSummaryLine(op, statusLabel, uiLang);
  const backendLabel = shouldShowTaskBackend(op) ? `${en ? "Backend" : "后端"}：${formatTaskBackend(op, uiLang)}` : "";
  if (summary && backendLabel) return `${summary.replace(/[。.]+$/, "")} · ${backendLabel}`;
  return summary || backendLabel;
}

export interface TaskRowAction {
  faultKind?: FaultActionKind;
  label: string;
  route?: RouteId;
  subPath?: string;
}

export function buildTaskRowFaultView(op: OperationItem, statusLabel: string, lang?: string | null): { summary: string; subtitle: string; retryable: boolean; actions: TaskRowAction[] } {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  const summary = formatTaskSummary(op, uiLang);
  const subtitle = formatTaskSubtitle(op, statusLabel, uiLang);
  const { required, forbidden } = requiredFaultActions(summary);
  const retryable = canRetryTaskOperation(op) && !forbidden.includes("retry");
  const target = taskTargetDestination(op, uiLang);
  const actions: TaskRowAction[] = [];
  if (retryable) actions.push({ faultKind: "retry", label: en ? "Retry" : "重试" });
  if (required.includes("open-settings-advanced") || op.kind === "ocr_install") {
    actions.push({ faultKind: "open-settings-advanced", label: en ? "Switch mirror" : "换下载镜像", route: "settings", subPath: "advanced" });
  }
  if (required.includes("open-logs")) {
    const keyword = op.kind === "ocr_install" ? "ocr" : (op.id || "").trim() || op.kind;
    actions.push({ faultKind: "open-logs", label: en ? "View logs" : "查看日志", route: "tasks", subPath: `logs/${keyword}` });
  }
  if (op.kind !== "ocr_install") {
    actions.push({ faultKind: target.route === "local-models" ? "open-local-models" : undefined, label: target.label, route: target.route, subPath: target.subPath });
  } else if (required.includes("open-local-models")) {
    actions.push({ faultKind: "open-local-models", label: en ? "Open Local models" : "去本地模型", route: "local-models", subPath: "models" });
  }
  return { summary, subtitle, retryable, actions };
}

export function taskSummaryLine(
  op: OperationItem,
  statusLabel: string,
  lang?: string | null,
): string | null {
  const summary = formatTaskSummary(op, lang).trim();
  if (!summary) return null;
  const norm = (s: string) => s.trim().replace(/[。.]+$/, "").toLowerCase();
  return norm(summary) === norm(statusLabel) ? null : summary;
}

export function formatTaskStart(
  op: Pick<OperationItem, "started_at">,
  lang?: string | null,
  now?: number,
): { text: string; title?: string } {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  const ms = parseMs(op.started_at);
  if (!Number.isFinite(ms)) {
    return { text: en ? "Unknown" : "未知" };
  }
  return {
    text: formatRelative(op.started_at, uiLang, now),
    title: formatRelativeTitle(op.started_at, uiLang),
  };
}

export function formatTaskDuration(
  op: Pick<OperationItem, "state" | "started_at" | "updated_at">,
  lang?: string | null,
): string {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  if (op.state === "running") return "—";
  const startMs = parseMs(op.started_at);
  const endMs = parseMs(op.updated_at);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return en ? "Unknown" : "未知";
  }
  return formatDuration(endMs - startMs, uiLang);
}

const ROUTE_OPEN_LABELS: Record<RouteId, { zh: string; en: string }> = {
  overview: { zh: "去概览", en: "Open Overview" },
  translate: { zh: "去翻译", en: "Open Translate" },
  channels: { zh: "去渠道", en: "Open Channels" },
  "local-models": { zh: "去本地模型", en: "Open Local models" },
  glossary: { zh: "去词库与术语", en: "Open Glossary" },
  connection: { zh: "去客户端与 API", en: "Open Clients & API" },
  cache: { zh: "去缓存", en: "Open Cache" },
  tasks: { zh: "去任务与日志", en: "Open Tasks & logs" },
  settings: { zh: "去设置", en: "Open Settings" },
};

export function taskTargetDestination(
  op: Pick<OperationItem, "kind" | "source"> &
    Partial<Pick<OperationItem, "state" | "step">>,
  lang?: string | null,
): { route: RouteId; subPath?: string; label: string } {
  const en = normalizeUiLang(lang) === "en";
  if (
    op.kind === "glossary_curate" &&
    op.state === "success" &&
    op.step === "curate_model_unavailable"
  ) {
    return {
      route: "glossary",
      subPath: "curate",
      label: en ? "Set curate model" : "去设置整理模型",
    };
  }
  const route = routeForOperation(op);
  let subPath: string | undefined;
  if (route === "local-models") {
    if (op.kind === "install" || op.kind === "import") {
      subPath = "models";
    } else if (
      op.kind === "prepare" ||
      op.kind === "start" ||
      op.kind === "stop" ||
      op.kind === "restart"
    ) {
      subPath = "instances";
    }
  }
  const copy = ROUTE_OPEN_LABELS[route] ?? ROUTE_OPEN_LABELS.overview;
  return { route, subPath, label: en ? copy.en : copy.zh };
}

export function matchesTaskSearch(
  op: OperationItem,
  needle: string,
  lang?: string | null,
  defaultModel?: string | null,
): boolean {
  const q = needle.trim().toLowerCase();
  if (!q) return true;
  const title = formatTaskTitle(op, lang, defaultModel).toLowerCase();
  const rawTitle = formatOperationTitle(op, lang).toLowerCase();
  const kind = formatOperationKind(op.kind, lang).toLowerCase();
  const summary = formatTaskSummary(op, lang).toLowerCase();
  return title.includes(q) || rawTitle.includes(q) || kind.includes(q) || summary.includes(q);
}

export interface LogPart {
  text: string;
  hit: boolean;
}

export interface HighlightedLogLine {
  lineNo: number;
  parts: LogPart[];
}

export interface LogViewResult {
  lines: HighlightedLogLine[];
  totalLines: number;
  matchCount: number;
  truncated: boolean;
}

export function splitLogLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function buildLineParts(line: string, needle: string): { parts: LogPart[]; hit: boolean } {
  if (!needle) return { parts: [{ text: line, hit: false }], hit: false };
  const lowerNeedle = needle.toLowerCase();
  if (!lowerNeedle.length) return { parts: [{ text: line, hit: false }], hit: false };
  const lowerLine = line.toLowerCase();
  if (lowerLine.length === line.length) {
    const parts: LogPart[] = [];
    let cursor = 0;
    let found = false;
    while (cursor < line.length) {
      const idx = lowerLine.indexOf(lowerNeedle, cursor);
      if (idx === -1) { parts.push({ text: line.slice(cursor), hit: false }); break; }
      found = true;
      if (idx > cursor) parts.push({ text: line.slice(cursor, idx), hit: false });
      const nextCursor = idx + lowerNeedle.length;
      parts.push({ text: line.slice(idx, nextCursor), hit: true });
      cursor = Math.max(nextCursor, cursor + 1);
    }
    return found ? { parts, hit: true } : { parts: [{ text: line, hit: false }], hit: false };
  }
  // Fallback when Unicode case folding changes string length (e.g., İ).
  return lowerLine.includes(lowerNeedle)
    ? { parts: [{ text: line, hit: true }], hit: true }
    : { parts: [{ text: line, hit: false }], hit: false };
}

export function highlightLogLines(text: string, needle: string, opts?: { onlyMatched?: boolean }): HighlightedLogLine[] {
  const lines = splitLogLines(text);
  const query = needle.trim();
  const onlyMatched = opts?.onlyMatched ?? true;
  const result: HighlightedLogLine[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!query) { result.push({ lineNo: i + 1, parts: [{ text: lines[i], hit: false }] }); continue; }
    const { parts, hit } = buildLineParts(lines[i], query);
    if (hit || !onlyMatched) result.push({ lineNo: i + 1, parts });
  }
  return result;
}

export function buildLogView(text: string, needle: string, mode: LogFilterMode, maxLines = MAX_LOG_LINES): LogViewResult {
  const allLines = splitLogLines(text);
  const query = needle.trim();
  let matchCount = 0;
  const filtered: HighlightedLogLine[] = [];
  for (let i = 0; i < allLines.length; i += 1) {
    if (!query) { filtered.push({ lineNo: i + 1, parts: [{ text: allLines[i], hit: false }] }); continue; }
    const { parts, hit } = buildLineParts(allLines[i], query);
    if (hit) matchCount += 1;
    if (hit || mode === "all") filtered.push({ lineNo: i + 1, parts });
  }
  const limit = maxLines > 0 ? maxLines : MAX_LOG_LINES;
  const truncated = filtered.length > limit;
  return { lines: truncated ? filtered.slice(filtered.length - limit) : filtered, totalLines: allLines.length, matchCount: query ? matchCount : 0, truncated };
}
