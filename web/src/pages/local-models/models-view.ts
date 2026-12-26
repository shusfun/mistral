import { formatDuration } from "@shared/design-system/format";
import { normalizeUiLang } from "@shared/design-system/errors";
import { t, type ManagerLocale } from "../../i18n";
import type {
  CatalogAsset,
  DeploymentView,
  DeviceInfoResponse,
  OperationItem,
} from "../../types";
import type { StatusState } from "../../ui/status-text";

const QUANT_MAP: readonly { re: RegExp; zh: string; en: string }[] = [
  { re: /[-_.]q2[_-]?k(?:[_-]?[sml])?\b/i, zh: "2 位量化", en: "2-bit" },
  { re: /[-_.]q3[_-]?k(?:[_-]?[sml])?\b/i, zh: "3 位量化", en: "3-bit" },
  { re: /[-_.]q4[_-]?k(?:[_-]?[sml])?\b|[-_.]q4[_-]?0\b/i, zh: "4 位量化", en: "4-bit" },
  { re: /[-_.]q5[_-]?k(?:[_-]?[sml])?\b|[-_.]q5[_-]?0\b/i, zh: "5 位量化", en: "5-bit" },
  { re: /[-_.]q6[_-]?k\b/i, zh: "6 位量化", en: "6-bit" },
  { re: /[-_.]q8[_-]?0\b|[-_.]q8[_-]?k\b/i, zh: "8 位量化", en: "8-bit" },
  { re: /[-_.]f16\b|[-_.]fp16\b/i, zh: "16 位浮点", en: "FP16" },
  { re: /[-_.]bf16\b/i, zh: "BF16", en: "BF16" },
];

/** 从模型文件名/ID 解析量化位数并转成人话；解析不出则原样返回。 */
export function humanizeModelName(rawId: string | undefined | null, lang?: string | null): string {
  const raw = (rawId || "").trim();
  if (!raw) return normalizeUiLang(lang) === "en" ? "Unknown model" : "未知模型";
  const en = normalizeUiLang(lang) === "en";
  const withoutExt = raw.replace(/\.gguf$/i, "");
  for (const item of QUANT_MAP) {
    if (item.re.test(withoutExt)) {
      const base = withoutExt.replace(item.re, "").replace(/[-_.]+$/, "").trim();
      if (!base) return raw;
      return en ? `${base} (${item.en})` : `${base}（${item.zh}）`;
    }
  }
  return raw;
}

/** 是否有可用 GPU 且当前后端未设为仅 CPU（决定预计占用显示「显存」还是「内存」）。 */
export function usesVramFootprint(
  deviceInfo: DeviceInfoResponse | null,
  backend?: string | null,
): boolean {
  const key = (backend || "").trim().toLowerCase();
  if (key === "cpu") return false;
  if (!deviceInfo) return false;
  return Boolean(
    deviceInfo.cuda ||
      deviceInfo.metal ||
      (deviceInfo.gpu_details && deviceInfo.gpu_details.length > 0),
  );
}

export interface ModelFitView {
  state: StatusState;
  label: string;
  estimated: number;
  memoryKind: "vram" | "ram";
  reason: string;
}

/** 评估模型在本机硬件上的适配结论与预计占用。 */
export function evaluateModelFit(
  asset: Pick<CatalogAsset, "size" | "format">,
  deviceInfo: DeviceInfoResponse | null,
  selectedBackend: string | undefined,
  locale: ManagerLocale,
): ModelFitView | null {
  const en = normalizeUiLang(locale) === "en";
  const useVram = usesVramFootprint(deviceInfo, selectedBackend);
  let budgetBytes = 0;
  if (useVram && deviceInfo?.gpu_details && deviceInfo.gpu_details.length > 0) {
    for (const g of deviceInfo.gpu_details) {
      if (g.total_bytes > budgetBytes) budgetBytes = g.total_bytes;
    }
  }
  if (!budgetBytes) {
    budgetBytes = deviceInfo?.available_bytes || deviceInfo?.memory_bytes || 0;
  }
  if (!budgetBytes) return null;

  const baseWeight = asset.format === "safetensors" ? asset.size / 3 : asset.size;
  const estimated = baseWeight * 1.25 + 512 * 1024 * 1024;
  const memoryKind: "vram" | "ram" = useVram ? "vram" : "ram";
  const kindWord = useVram ? (en ? "VRAM" : "显存") : en ? "RAM" : "内存";

  if (estimated <= budgetBytes * 0.78) {
    return {
      state: "ok",
      label: t(locale, "suitable"),
      estimated,
      memoryKind,
      reason: en
        ? `Runs smoothly on local ${kindWord}`
        : useVram
          ? "本机显卡可流畅运行"
          : "本机内存可流畅运行",
    };
  }
  if (estimated <= budgetBytes * 1.05) {
    return {
      state: "attention",
      label: t(locale, "tight"),
      estimated,
      memoryKind,
      reason: en ? `${kindWord} is tight` : `${kindWord}偏紧，建议降低并发`,
    };
  }
  return {
    state: "fault",
    label: t(locale, "unsuitable"),
    estimated,
    memoryKind,
    reason: en ? `Exceeds available ${kindWord}` : `超出本机可用${kindWord}`,
  };
}

/** 推荐模型的理由文案。 */
export function buildRecommendReason(
  asset: Pick<CatalogAsset, "id" | "recommended">,
  fit: ModelFitView | null,
  lang?: string | null,
): string {
  const en = normalizeUiLang(lang) === "en";
  if (asset.recommended) {
    return en
      ? "Best balance of quality and speed"
      : "质量和速度最均衡";
  }
  if (/q8|f16|bf16/i.test(asset.id)) {
    return en ? "Higher quality, slightly slower" : "质量更好，速度稍慢";
  }
  if (/q6/i.test(asset.id)) {
    return en ? "Balanced high precision" : "更高精度，速度适中";
  }
  return fit?.reason || "";
}

/** 统计已安装模型数量与总占用字节数。 */
export function summarizeInstalledModels(
  models: readonly Pick<CatalogAsset, "size">[],
): { count: number; totalBytes: number } {
  let totalBytes = 0;
  for (const m of models) {
    if (typeof m.size === "number" && Number.isFinite(m.size) && m.size > 0) {
      totalBytes += m.size;
    }
  }
  return { count: models.length, totalBytes };
}

/** 统计某已装模型被多少个实例引用。 */
export function countModelUsages(
  model: Pick<CatalogAsset, "id" | "version">,
  deployments: readonly Pick<DeploymentView, "model" | "model_version">[],
): number {
  let count = 0;
  for (const dep of deployments) {
    if (dep.model === model.id && (!dep.model_version || dep.model_version === model.version)) {
      count += 1;
    }
  }
  return count;
}

/** 筛选当前正在下载的模型/导入任务。 */
export function findActiveDownloadOps(
  ops: readonly OperationItem[] | undefined | null,
): OperationItem[] {
  if (!ops?.length) return [];
  return ops.filter(
    (op) =>
      op.state === "running" &&
      ((op.kind === "install" && op.asset_kind === "model") || op.kind === "import"),
  );
}

/** 根据进度与经过时间估算剩余毫秒数；算不出时返回 null。 */
export function estimateDownloadEtaMs(
  op: Pick<OperationItem, "progress" | "total" | "updated_at"> & { started_at?: string },
  sample?: { startedAtMs: number; startBytes: number; nowMs: number },
): number | null {
  const progress = Number.isFinite(op.progress) && op.progress > 0 ? op.progress : 0;
  const total = Number.isFinite(op.total) && op.total > 0 ? op.total : 0;
  if (total <= 0 || progress <= 0 || progress >= total) return null;

  let elapsedMs = 0;
  let deltaBytes = 0;
  if (sample && sample.nowMs > sample.startedAtMs && progress > sample.startBytes) {
    elapsedMs = sample.nowMs - sample.startedAtMs;
    deltaBytes = progress - sample.startBytes;
  } else if (op.started_at && op.updated_at) {
    const startMs = Date.parse(op.started_at);
    const updatedMs = Date.parse(op.updated_at);
    if (Number.isFinite(startMs) && Number.isFinite(updatedMs) && updatedMs > startMs) {
      elapsedMs = updatedMs - startMs;
      deltaBytes = progress;
    }
  }
  if (elapsedMs < 500 || deltaBytes <= 0) return null;
  const bytesPerMs = deltaBytes / elapsedMs;
  const remainingMs = (total - progress) / bytesPerMs;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null;
  return remainingMs;
}

export function formatDownloadEta(etaMs: number | null, lang?: string | null): string {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  if (etaMs === null || !Number.isFinite(etaMs) || etaMs <= 0) {
    return en ? "ETA unknown" : "剩余时间未知";
  }
  const text = formatDuration(etaMs, uiLang);
  return en ? `~${text} left` : `约 ${text}`;
}

/** 选出推荐下载区第一个未安装的推荐项（用于给唯一实心主按钮「下载」）。 */
export function pickPrimaryDownloadId(
  catalogModels: readonly CatalogAsset[],
  installedModels: readonly Pick<CatalogAsset, "id" | "version">[],
): string | undefined {
  const isInstalled = (m: CatalogAsset) =>
    installedModels.some((im) => im.id === m.id && im.version === m.version);
  return (
    catalogModels.find((m) => Boolean(m.recommended) && !isInstalled(m))?.id ||
    (!installedModels.length ? catalogModels.find((m) => !isInstalled(m))?.id : undefined)
  );
}
