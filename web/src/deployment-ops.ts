import { normalizeUiLang } from "@shared/design-system/errors";
import { formatBytes } from "@shared/design-system/format";
import type { ManagerLocale } from "./i18n";
import type { CatalogAsset, DeploymentView, OperationItem } from "./types";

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
