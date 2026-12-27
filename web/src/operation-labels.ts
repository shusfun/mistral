import { normalizeUiLang, resolveError } from "@shared/design-system/errors";
import { formatBytes } from "@shared/design-system/format";
import type { StatusState } from "./ui/status-text";
import type { OperationItem } from "./types";
import { formatVersionLabel } from "./update-check";

export interface OperationLabelPair {
  zh: string;
  en: string;
}

export const OPERATION_KIND_LABELS: Record<string, OperationLabelPair> = {
  install: { zh: "下载与安装", en: "Install" },
  prepare: { zh: "部署准备与启动", en: "Prepare deployment" },
  import: { zh: "本地模型导入", en: "Import model" },
  ocr_install: { zh: "安装 OCR 引擎", en: "Install OCR engine" },
  update: { zh: "更新 mistral", en: "Update mistral" },
  fallback_cpu: { zh: "切换至 CPU", en: "Switch to CPU" },
  start: { zh: "启动实例", en: "Start instance" },
  stop: { zh: "停止实例", en: "Stop instance" },
  restart: { zh: "重启实例", en: "Restart instance" },
  glossary_curate: { zh: "术语整理", en: "Glossary curation" },
};

export const OPERATION_STEP_LABELS: Record<string, OperationLabelPair> = {
  checking: { zh: "正在检查", en: "Checking" },
  switching_source: { zh: "正在切换更新源", en: "Switching update source" },
  retrying: { zh: "正在重试连接", en: "Retrying connection" },
  downloading: { zh: "正在下载", en: "Downloading" },
  verifying: { zh: "正在校验完整性", en: "Verifying integrity" },
  extracting: { zh: "正在解压", en: "Extracting" },
  importing: { zh: "正在导入文件", en: "Importing files" },
  queued: { zh: "排队中", en: "Queued" },
  preparing: { zh: "正在准备", en: "Preparing" },
  preparing_model: { zh: "正在准备模型", en: "Preparing model" },
  preparing_engine: { zh: "正在准备推理引擎", en: "Preparing engine" },
  saving_deployment: { zh: "正在保存部署配置", en: "Saving deployment" },
  starting: { zh: "正在启动", en: "Starting" },
  ready_to_restart: { zh: "已就绪，等待重启", en: "Ready to restart" },
  update_ready: { zh: "更新包已就绪，等待重启", en: "Update ready, awaiting restart" },
  already_current: { zh: "已是最新版本", en: "Already up to date" },
  ready: { zh: "已就绪", en: "Ready" },
  curating: { zh: "正在整理术语", en: "Curating glossary" },
  no_new_cache: { zh: "无新缓存，无需整理", en: "No new cache entries" },
  no_new_cloud_cache: { zh: "暂无新增云端译文", en: "No new cloud cache" },
  daily_limit_reached: { zh: "已达每日调用上限", en: "Daily call limit reached" },
  curate_model_unavailable: { zh: "整理模型不可用，已跳过", en: "Curate model unavailable" },
  no_candidates: { zh: "未发现新候选词", en: "No new candidates" },
  no_pending: { zh: "没有待确认术语", en: "No pending terms" },
  no_active_auto: { zh: "没有可清洗的自动术语", en: "No auto terms to audit" },
};

export const GLOSSARY_CURATE_SKIPPED_STEPS = new Set([
  "no_new_cache",
  "no_new_cloud_cache",
  "daily_limit_reached",
  "curate_model_unavailable",
  "no_candidates",
  "no_pending",
  "no_active_auto",
]);

export const MODEL_REFRESH_OPERATION_KINDS = new Set([
  "install",
  "import",
  "prepare",
  "fallback_cpu",
  "start",
  "stop",
  "restart",
]);

export function shouldRefreshModelsForOperation(kind?: string | null): boolean {
  if (!kind) return false;
  return MODEL_REFRESH_OPERATION_KINDS.has(kind.trim());
}

export function isGlossaryCurateSkippedStep(step?: string | null): boolean {
  if (!step) return false;
  return GLOSSARY_CURATE_SKIPPED_STEPS.has(step.trim());
}

export const OPERATION_STATE_LABELS: Record<string, OperationLabelPair> = {
  queued: { zh: "排队中", en: "Queued" },
  running: { zh: "进行中", en: "Running" },
  pending_restart: { zh: "待重启生效", en: "Pending restart" },
  success: { zh: "已完成", en: "Completed" },
  failed: { zh: "失败", en: "Failed" },
  cancelled: { zh: "已取消", en: "Cancelled" },
  interrupted: { zh: "已中断", en: "Interrupted" },
};

export interface OperationActionLabels {
  cancel: string;
  retry: string;
  restart: string;
}

export function getOperationActionLabels(
  lang?: string | null,
): OperationActionLabels {
  const en = normalizeUiLang(lang) === "en";
  return en
    ? { cancel: "Cancel", retry: "Retry", restart: "Restart now" }
    : { cancel: "取消", retry: "重试", restart: "立即重启" };
}

/** 后端没有独立的 queued state，约定 running + step === "queued" 表示排队中。 */
export function isQueuedOperation(
  op: Pick<OperationItem, "state" | "step">,
): boolean {
  return op.state === "running" && (op.step || "").trim() === "queued";
}

export function operationStatusState(
  op: Pick<OperationItem, "state" | "step">,
): StatusState {
  if (isQueuedOperation(op)) return "queued";
  switch (op.state) {
    case "running":
      return "active";
    case "pending_restart":
      return "active";
    case "success":
      return "ok";
    case "failed":
      return "fault";
    case "cancelled":
      return "off";
    case "interrupted":
      return "attention";
    default:
      return "unknown";
  }
}

export function formatOperationStatusLabel(
  op: Pick<OperationItem, "state" | "step">,
  lang?: string | null,
): string {
  if (isQueuedOperation(op)) {
    return normalizeUiLang(lang) === "en" ? "Queued" : "排队中";
  }
  return formatOperationState(op.state, lang);
}

export function isIndeterminate(
  op: Pick<OperationItem, "state" | "step" | "total">,
): boolean {
  if (op.state !== "running") return false;
  if (isQueuedOperation(op)) return true;
  return !(Number.isFinite(op.total) && op.total > 0);
}

export function formatOperationKind(
  kind?: string | null,
  lang?: string | null,
): string {
  const en = normalizeUiLang(lang) === "en";
  if (!kind) return en ? "Background task" : "后台任务";
  const hit = OPERATION_KIND_LABELS[kind];
  if (hit) return en ? hit.en : hit.zh;
  return en ? "Background task" : "后台任务";
}

/**
 * 拼接任务完成文案。中文里若任务名以 ASCII 字符结尾（如「更新 mistral」），与「已完成。」之间补空格。
 */
export function formatOperationCompletedText(
  kindLabel: string,
  lang?: string | null,
): string {
  const en = normalizeUiLang(lang) === "en";
  const label = kindLabel.trim();
  if (en) return `${label} completed.`;
  const needsSpace = /[A-Za-z0-9]$/.test(label);
  return needsSpace ? `${label} 已完成。` : `${label}已完成。`;
}

/** 构造后台任务完成 Toast 文案：保留非重复的 op.detail 摘要，避免丢失整理结果等信息。 */
export function formatOperationToastMessage(
  op: Pick<OperationItem, "kind" | "asset_id" | "detail">,
  lang?: string | null,
): string {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  const kindLabel = formatOperationKind(op.kind, uiLang);
  const completed = formatOperationCompletedText(kindLabel, uiLang);
  const base = completed.replace(/[。.]+$/, "");
  const detail = (op.detail || "").trim();
  const detailClean = detail.replace(/[。.]+$/, "");
  const assetId = (op.asset_id || "").trim();
  const isGenericDetail =
    !detailClean ||
    detailClean === base ||
    detail === completed ||
    detailClean === kindLabel ||
    detailClean === assetId;
  if (!isGenericDetail) {
    return en ? `${base}: ${detailClean}.` : `${base}：${detailClean}。`;
  }
  if (assetId) {
    return en ? `${base}: ${assetId}.` : `${base}：${assetId}。`;
  }
  return completed;
}

/**
 * 为任务记录生成展示标题。
 * install 且 asset_kind === "engine" 而 asset_id 为空时，补齐「推理运行时」对象名。
 */
export function formatOperationTitle(
  op: Pick<OperationItem, "kind" | "asset_kind" | "asset_id" | "deployment_id">,
  lang?: string | null,
): string {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  const assetId = (op.asset_id || "").trim();
  if (op.kind === "install" && op.asset_kind === "engine" && !assetId) {
    return en
      ? "Download & install · Inference runtime"
      : "下载与安装 · 推理运行时";
  }
  const kindLabel = formatOperationKind(op.kind, uiLang);
  const target =
    op.kind === "update" && assetId
      ? formatVersionLabel(assetId)
      : assetId || (op.deployment_id || "").trim();
  return target ? `${kindLabel} · ${target}` : kindLabel;
}

export function formatOperationStep(
  step?: string | null,
  lang?: string | null,
): string {
  const en = normalizeUiLang(lang) === "en";
  if (!step) return en ? "Working…" : "处理中";
  const hit = OPERATION_STEP_LABELS[step];
  if (hit) return en ? hit.en : hit.zh;
  // 未知 step 一律显示中文「处理中」/英文「Working…」，不裸露英文标识。
  return en ? "Working…" : "处理中";
}

export function formatOperationState(
  state?: string | null,
  lang?: string | null,
): string {
  const en = normalizeUiLang(lang) === "en";
  if (!state) return en ? "Working…" : "处理中";
  const hit = OPERATION_STATE_LABELS[state];
  if (hit) return en ? hit.en : hit.zh;
  return en ? "Working…" : "处理中";
}

export interface OperationProgressInfo {
  stepLabel: string;
  progressText: string;
  percent: number | null;
  percentLabel: string;
  unknownHint: string;
  indeterminate: boolean;
  isFileCount: boolean;
}

export function formatOperationProgress(
  op: Pick<OperationItem, "kind" | "state" | "step" | "progress" | "total">,
  lang?: string | null,
): OperationProgressInfo {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  const isFileCount = op.kind === "import" || op.step === "importing";
  const isBatchCount = op.kind === "glossary_curate";
  const stepLabel = formatOperationStep(op.step, uiLang);
  const unknownText = en ? "Progress unknown" : "进度未知";

  if (isQueuedOperation(op)) {
    return {
      stepLabel: en ? "Waiting for other tasks" : "等待其他任务完成",
      progressText: "",
      percent: null,
      percentLabel: "",
      unknownHint: "",
      indeterminate: true,
      isFileCount,
    };
  }

  const safeProgress = Number.isFinite(op.progress) && op.progress > 0 ? op.progress : 0;
  const safeTotal = Number.isFinite(op.total) && op.total > 0 ? op.total : 0;

  if (safeTotal > 0) {
    const percent = Math.min(100, Math.round((safeProgress / safeTotal) * 100));
    const percentLabel = `${percent}%`;
    if (isBatchCount) {
      return {
        stepLabel,
        progressText: en
          ? `${safeProgress} / ${safeTotal} batch(es)`
          : `${safeProgress} / ${safeTotal} 批`,
        percent,
        percentLabel,
        unknownHint: "",
        indeterminate: false,
        isFileCount: false,
      };
    }
    if (isFileCount) {
      return {
        stepLabel,
        progressText: en
          ? `${safeProgress} / ${safeTotal} file(s)`
          : `${safeProgress} / ${safeTotal} 个文件`,
        percent,
        percentLabel,
        unknownHint: "",
        indeterminate: false,
        isFileCount: true,
      };
    }
    return {
      stepLabel,
      progressText: `${formatBytes(safeProgress, uiLang)} / ${formatBytes(safeTotal, uiLang)}`,
      percent,
      percentLabel,
      unknownHint: "",
      indeterminate: false,
      isFileCount: false,
    };
  }

  if (safeProgress > 0) {
    return {
      stepLabel,
      progressText: isBatchCount
        ? en
          ? `${safeProgress} batch(es)`
          : `${safeProgress} 批`
        : isFileCount
          ? en
            ? `${safeProgress} file(s)`
            : `${safeProgress} 个文件`
          : formatBytes(safeProgress, uiLang),
      percent: null,
      percentLabel: "",
      unknownHint: unknownText,
      indeterminate: true,
      isFileCount,
    };
  }

  const indeterminate = isIndeterminate(op);
  return {
    stepLabel,
    progressText: "",
    percent: null,
    percentLabel: "",
    unknownHint: indeterminate ? unknownText : "",
    indeterminate,
    isFileCount,
  };
}

export interface PickOperationFilter {
  kind: string | readonly string[];
  assetId?: string;
  assetKind?: string;
  deploymentId?: string;
  source?: string;
}

function opTimestamp(op: OperationItem): number {
  const ms = Date.parse(op.updated_at || "");
  return Number.isFinite(ms) ? ms : 0;
}

function isActiveState(state: OperationItem["state"]): boolean {
  return state === "running" || state === "pending_restart";
}

export function pickOperation(
  ops: readonly OperationItem[] | undefined | null,
  filter: PickOperationFilter,
): OperationItem | undefined {
  if (!ops?.length) return undefined;
  const kinds = Array.isArray(filter.kind) ? filter.kind : [filter.kind];
  const matches = ops.filter((op) => {
    if (!kinds.includes(op.kind)) return false;
    if (filter.assetId !== undefined && op.asset_id !== filter.assetId) {
      return false;
    }
    if (filter.assetKind !== undefined && op.asset_kind !== filter.assetKind) {
      return false;
    }
    if (
      filter.deploymentId !== undefined &&
      op.deployment_id !== filter.deploymentId
    ) {
      return false;
    }
    if (filter.source !== undefined && op.source !== filter.source) {
      return false;
    }
    return true;
  });
  if (!matches.length) return undefined;

  let best = matches[0];
  let bestTime = opTimestamp(best);
  for (let i = 1; i < matches.length; i++) {
    const candidate = matches[i];
    const t = opTimestamp(candidate);
    if (t > bestTime) {
      best = candidate;
      bestTime = t;
    } else if (t === bestTime && isActiveState(candidate.state) && !isActiveState(best.state)) {
      best = candidate;
    }
  }
  return best;
}

const OCR_ENGINE_ERROR_CODES = new Set([
  "supplement_repository_required",
  "engine_exited",
  "engine_start_failed",
  "engine_inference_failed",
  "model_load_timeout",
  "runtime_cooldown",
]);

/**
 * OCR 安装/运行失败时返回 OCR 专用说明文案，避免套用推理运行时「可改用 CPU」话术。
 * 引导用户：重试 / 在「设置 → 高级」换下载镜像 / 在「任务与日志 → 运行日志」查看日志。
 */
export function formatOcrFailureMessage(
  error?: string | null,
  lang?: string | null,
): string {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  const raw = (error || "").trim();
  const code = raw.split(":")[0];
  if (code === "supplement_repository_required") {
    return en
      ? "The official download source has no matching OCR package for this device, so retrying will not help. Switch download mirror in Settings → Advanced, or check the Logs tab."
      : "官方下载源没有适合本机的 OCR 安装包，重试不会成功；可到「设置 → 高级」换下载镜像，或在「运行日志」查看详情。";
  }
  if (code === "engine_exited") {
    return en
      ? "OCR engine exited unexpectedly. Retry, switch download mirror in Settings → Advanced, or check logs."
      : "OCR 引擎异常退出：可重试、到「设置 → 高级」换下载镜像，或查看日志。";
  }
  const msg = raw ? resolveError(raw, uiLang).message : "";
  if (!msg || /cpu/i.test(msg) || OCR_ENGINE_ERROR_CODES.has(code)) {
    return en
      ? "OCR installation failed. Retry, switch download mirror in Settings → Advanced, or check logs."
      : "OCR 安装失败：可重试、到「设置 → 高级」换下载镜像，或查看日志。";
  }
  return msg;
}

function extractMissingSignatureAssetName(
  op: Pick<OperationItem, "asset_id" | "detail" | "error">,
): string {
  const assetId = (op.asset_id || "").trim();
  if (assetId) return assetId;
  for (const raw of [op.detail, op.error]) {
    const text = (raw || "").trim();
    const prefix = "asset_signature_missing:";
    if (text.startsWith(prefix)) {
      const rest = text.slice(prefix.length).trim();
      if (rest && rest !== "signature URL is missing") return rest;
    }
  }
  return "";
}

/** 构造任务失败的人话文案；缺少签名时带出具体资产名。 */
export function formatOperationErrorMessage(
  op: Pick<OperationItem, "error" | "detail" | "asset_id">,
  lang?: string | null,
): string {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  const resolved = resolveError(op.error, uiLang);
  if (resolved.code === "asset_signature_missing") {
    const assetName = extractMissingSignatureAssetName(op);
    if (assetName) {
      return en
        ? `The release package for this engine (${assetName}) is missing a signature and cannot be installed online yet. Already installed engines are unaffected.`
        : `这个引擎的发布包（${assetName}）缺少签名，暂时不能在线安装；已经安装的引擎不受影响。`;
    }
  }
  return resolved.message;
}
