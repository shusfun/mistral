import { formatBytes, normalizeUiLang, resolveError, type UiLang } from "@shared/design-system/errors";
import type { ManagerLocale } from "./i18n";
import { formatOperationKind } from "./operation-labels";
import type { CatalogAsset, DeploymentView, OperationItem, RouteId } from "./types";

export const VALID_ROUTE_IDS: ReadonlySet<RouteId> = new Set<RouteId>([
  "overview",
  "translate",
  "instances",
  "models",
  "channels",
  "cache",
  "device",
  "connection",
  "activity",
  "updates",
]);

export function sanitizeRouteId(raw?: string | null): RouteId | null {
  if (!raw || typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^[#/]+/, "");
  if (!cleaned) return null;
  if (VALID_ROUTE_IDS.has(cleaned as RouteId)) {
    return cleaned as RouteId;
  }
  return null;
}

/**
 * 解析一次性免密登录 URL fragment（#exchange=<code>&route=<route>&ui=<instance>），
 * 仅允许白名单内的路由，非法值一律安全回退 #overview。
 */
export function resolveExchangeHash(
  rawHash: string,
): { code: string; nextHash: string } | null {
  const cleaned = (rawHash || "").replace(/^#/, "");
  if (!cleaned || !cleaned.includes("exchange=")) return null;
  const params = new URLSearchParams(cleaned);
  const code = params.get("exchange");
  if (!code) return null;

  const uiTarget = params.get("ui");
  if (uiTarget && uiTarget.trim()) {
    return { code, nextHash: `#instances/${encodeURIComponent(uiTarget.trim())}` };
  }
  const route = sanitizeRouteId(params.get("route"));
  return { code, nextHash: route ? `#${route}` : "#overview" };
}

/** 与 B2 D2 对齐的任务归属页面映射。 */
export function routeForOperation(
  op: Pick<OperationItem, "kind" | "source">,
): RouteId {
  switch (op.kind) {
    case "update":
      return "updates";
    case "install":
    case "import":
      return "models";
    case "prepare":
    case "start":
    case "stop":
    case "restart":
      return "instances";
    case "ocr_install":
      return op.source === "translate" ? "translate" : "updates";
    case "fallback_cpu":
      return "overview";
    default:
      return "overview";
  }
}

export function canRetryOperation(
  op: Pick<OperationItem, "kind" | "state">,
): boolean {
  if (
    op.state !== "failed" &&
    op.state !== "cancelled" &&
    op.state !== "interrupted"
  ) {
    return false;
  }
  return (
    op.kind === "prepare" ||
    op.kind === "install" ||
    op.kind === "fallback_cpu" ||
    op.kind === "ocr_install" ||
    op.kind === "update"
  );
}

const EXCLUSIVE_SHARED_KINDS = new Set([
  "install",
  "ocr_install",
  "update",
  "fallback_cpu",
  "import",
]);

/**
 * 与后端 internal/app/task_lock.go 和 prepare.go 的互斥规则对齐，
 * 返回当前真正会冲突的运行中任务，避免一个任务跑着时禁用所有无关历史任务重试。
 */
export function findConflictingRunningOp(
  op: Pick<OperationItem, "id" | "kind" | "deployment_id">,
  ops: readonly OperationItem[] | undefined | null,
): OperationItem | undefined {
  if (!ops?.length) return undefined;
  for (const running of ops) {
    if (running.state !== "running") continue;
    if (running.id && op.id && running.id === op.id) continue;
    if (op.kind === "update") {
      return running;
    }
    if (op.kind === "prepare") {
      if (
        running.kind === "prepare" &&
        running.deployment_id === op.deployment_id
      ) {
        return running;
      }
      continue;
    }
    if (
      op.kind === "install" ||
      op.kind === "ocr_install" ||
      op.kind === "fallback_cpu"
    ) {
      if (EXCLUSIVE_SHARED_KINDS.has(running.kind)) {
        return running;
      }
    }
  }
  return undefined;
}

export function formatConflictMessage(
  conflictKind?: string | null,
  lang?: string | null,
): string {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  if (!conflictKind) {
    return en
      ? "Another installation task is currently running. Please wait until it finishes."
      : "另一项安装或更新任务正在进行，请完成后再试。";
  }
  const kindLabel = formatOperationKind(conflictKind, uiLang);
  return en
    ? `Currently running: ${kindLabel}. Please try again after it finishes.`
    : `正在${kindLabel}，完成后再试。`;
}

export interface ConflictErrorLike {
  message?: string;
  conflictKind?: string;
  conflictId?: string;
}

/**
 * 统一解析长任务触发报错；409 installation_in_progress 携带 conflict_kind 时返回人话说明。
 */
export function resolveTaskTriggerError(
  err: unknown,
  lang: UiLang,
): { message: string; detail?: string; cancelled: boolean } {
  const candidate = err as ConflictErrorLike | null | undefined;
  if (candidate && candidate.message === "installation_in_progress") {
    return {
      message: formatConflictMessage(candidate.conflictKind, lang),
      detail: candidate.conflictId
        ? `${candidate.conflictKind || "task"}:${candidate.conflictId}`
        : undefined,
      cancelled: false,
    };
  }
  const resolved = resolveError(err, lang);
  return {
    message: resolved.message,
    detail:
      resolved.raw && resolved.raw !== resolved.message
        ? resolved.raw
        : undefined,
    cancelled: resolved.isCancelled,
  };
}

export function getDeploymentDisplayName(
  dep: Pick<DeploymentView, "id" | "default">,
  en: boolean,
): string {
  if (dep.default) {
    return en ? "Default instance" : "默认实例";
  }
  return dep.id;
}

function opTimestampMs(op: OperationItem): number {
  const ms = Date.parse(op.updated_at || "");
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * 为指定部署实例挑选最相关的 prepare 长任务（优先 running，其次最新 updated_at）。
 * 修正历史 bug：默认实例的 d.id 为模型名而非 "default"，改用 d.default === true 判定。
 */
export function pickDeploymentPrepareOp(
  ops: readonly OperationItem[] | undefined | null,
  dep: Pick<DeploymentView, "id" | "default" | "model">,
): OperationItem | undefined {
  if (!ops?.length) return undefined;
  const matches = ops.filter((op) => {
    if (op.kind !== "prepare") return false;
    if (op.deployment_id === dep.id) return true;
    if (dep.default) {
      if (!op.deployment_id || op.deployment_id === "default") return true;
      if (dep.model && op.deployment_id === dep.model) return true;
    }
    return false;
  });
  if (!matches.length) return undefined;
  matches.sort((a, b) => {
    const aActive = a.state === "running" ? 1 : 0;
    const bActive = b.state === "running" ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    return opTimestampMs(b) - opTimestampMs(a);
  });
  return matches[0];
}

/**
 * 为指定部署实例挑选最新相关 fallback_cpu 长任务。
 */
export function pickDeploymentFallbackOp(
  ops: readonly OperationItem[] | undefined | null,
  dep?: Pick<DeploymentView, "id" | "default" | "model"> | null,
): OperationItem | undefined {
  if (!ops?.length) return undefined;
  const matches = ops.filter((op) => {
    if (op.kind !== "fallback_cpu") return false;
    if (!dep) return true;
    if (op.deployment_id === dep.id) return true;
    if (dep.default) {
      if (!op.deployment_id || op.deployment_id === "default") return true;
      if (dep.model && op.deployment_id === dep.model) return true;
    }
    return false;
  });
  if (!matches.length) return undefined;
  matches.sort((a, b) => {
    const aActive = a.state === "running" ? 1 : 0;
    const bActive = b.state === "running" ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    return opTimestampMs(b) - opTimestampMs(a);
  });
  return matches[0];
}

export interface BackendResolutionView {
  backend_requested?: string;
  backend_resolved?: string;
  backend_reason?: string;
  backend_gpu?: string;
}

/**
 * 把 GET /api/v1/assets 返回的 auto 后端匹配结果翻成人话。
 * 用户手动指定后端（reason === "explicit" 或 requested !== "auto"）时返回 null。
 */
export function formatBackendResolution(
  res: BackendResolutionView | null | undefined,
  locale: ManagerLocale,
): string | null {
  if (!res || res.backend_requested !== "auto") return null;
  const en = locale === "en-US";
  const gpu = (res.backend_gpu || "").trim();
  switch (res.backend_reason) {
    case "cuda_detected":
      return en
        ? gpu
          ? `Auto-matched: NVIDIA CUDA (detected ${gpu})`
          : "Auto-matched: NVIDIA CUDA"
        : gpu
          ? `自动匹配：NVIDIA CUDA（检测到 ${gpu}）`
          : "自动匹配：NVIDIA CUDA";
    case "cuda_asset_missing_fallback_cpu":
      return en
        ? gpu
          ? `Auto-matched: CPU (${gpu} detected, but no CUDA build is available for this platform)`
          : "Auto-matched: CPU (CUDA detected, but no CUDA build is available yet)"
        : gpu
          ? `自动匹配：CPU（检测到 ${gpu}，但暂无对应 CUDA 发行包，已回退 CPU）`
          : "自动匹配：CPU（暂无对应 CUDA 发行包，已回退 CPU）";
    case "metal_apple_silicon":
      return en
        ? "Auto-matched: Apple Metal (Apple Silicon)"
        : "自动匹配：Apple Metal（Apple Silicon）";
    case "no_cuda_detected":
      return en
        ? "Auto-matched: CPU (no compatible NVIDIA CUDA detected)"
        : "自动匹配：CPU（未检测到可用 NVIDIA CUDA）";
    case "explicit":
      return null;
    default: {
      if (!res.backend_resolved) return null;
      const upper = res.backend_resolved.toUpperCase();
      return en ? `Auto-matched: ${upper}` : `自动匹配：${upper}`;
    }
  }
}

/**
 * 格式化匹配的推理运行时发行包摘要。
 * 只有 id 非空才返回文案；size 非正数时不显示体积；version / source 为空时不留空分隔符。
 */
export function formatEngineAssetSummary(
  asset: Pick<CatalogAsset, "id" | "version" | "size" | "source"> | null | undefined,
  locale: ManagerLocale,
  formatSource: (source: string) => string = (s) => s,
): string | null {
  const id = (asset?.id || "").trim();
  if (!id) return null;
  const uiLang = normalizeUiLang(locale);
  const en = uiLang === "en";
  const version = (asset?.version || "").trim();
  const size =
    typeof asset?.size === "number" && Number.isFinite(asset.size) && asset.size > 0
      ? formatBytes(asset.size, uiLang)
      : "";
  const rawSource = (asset?.source || "").trim();
  const source = rawSource ? formatSource(rawSource).trim() : "";
  const meta = [version, size, source].filter(Boolean);
  if (en) {
    return meta.length
      ? `Matched package: ${id} (${meta.join(", ")})`
      : `Matched package: ${id}`;
  }
  return meta.length
    ? `匹配发行包：${id}（${meta.join(" · ")}）`
    : `匹配发行包：${id}`;
}

export function extractLatestInstallOp(
  ops: readonly OperationItem[] | undefined | null,
  assetKind: "engine" | "model",
  assetId?: string,
): OperationItem | undefined {
  if (!ops?.length) return undefined;
  const matches = ops.filter((op) => {
    if (op.kind !== "install") return false;
    if (op.asset_kind !== assetKind) return false;
    if (assetKind === "model" && assetId !== undefined) {
      return op.asset_id === assetId;
    }
    return true;
  });
  if (!matches.length) return undefined;
  matches.sort((a, b) => {
    const aActive = a.state === "running" ? 1 : 0;
    const bActive = b.state === "running" ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    return opTimestampMs(b) - opTimestampMs(a);
  });
  return matches[0];
}
