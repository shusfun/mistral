import { normalizeUiLang, resolveError } from "@shared/design-system/errors";
import { formatBytes } from "@shared/design-system/format";
import { isRetryableInstallError } from "../../long-task";
import { formatOcrFailureMessage } from "../../operation-labels";
import { formatBackend, type ManagerLocale } from "../../i18n";
import type { DeviceInfoResponse, OperationItem } from "../../types";
import type { StatusState } from "../../ui/status-text";

export type DeviceDetectState = "detecting" | "ready" | "failed";

export interface AccelBadgeView {
  state: StatusState;
  label: string;
}

/**
 * 硬件加速徽章（修复 B5）：
 * deviceInfo 为空时严禁误标 CPU，按 detectState 显示「检测中…」或「未知」。
 */
export function accelBadge(
  deviceInfo: DeviceInfoResponse | null,
  detectState: DeviceDetectState,
  lang?: string | null,
): AccelBadgeView {
  const en = normalizeUiLang(lang) === "en";
  if (!deviceInfo) {
    if (detectState === "detecting") {
      return { state: "active", label: en ? "Detecting…" : "检测中…" };
    }
    return { state: "unknown", label: en ? "Unknown" : "未知" };
  }
  if (deviceInfo.cuda) {
    return { state: "ok", label: "CUDA" };
  }
  if (deviceInfo.metal) {
    return { state: "ok", label: "Metal" };
  }
  return { state: "off", label: en ? "CPU only" : "仅 CPU" };
}

/** 按当前操作系统列出可选的加速后端选项（从旧 ModelsPage 迁入）。 */
export function getBackendOptions(
  locale: ManagerLocale,
  platformOrOs?: string,
): { value: string; label: string }[] {
  const os = (platformOrOs || "").toLowerCase().split("/")[0];
  const opts: { value: string; label: string }[] = [
    { value: "auto", label: formatBackend(locale, "auto") },
    { value: "cpu", label: formatBackend(locale, "cpu") },
  ];
  if (os === "darwin") {
    opts.push({ value: "metal", label: formatBackend(locale, "metal") });
  } else if (os === "windows" || os === "linux") {
    opts.push({ value: "cuda", label: formatBackend(locale, "cuda") });
  } else {
    opts.push({ value: "cuda", label: formatBackend(locale, "cuda") });
    opts.push({ value: "metal", label: formatBackend(locale, "metal") });
  }
  return opts;
}

/** 运行时与硬件页 SegmentedControl 选项：自动 / CUDA(或 Metal) / 仅 CPU。 */
export function getAccelSegmentedOptions(
  locale: ManagerLocale,
  platformOrOs?: string,
): { value: string; label: string }[] {
  const en = normalizeUiLang(locale) === "en";
  const os = (platformOrOs || "").toLowerCase().split("/")[0];
  const accelOpt =
    os === "darwin"
      ? { value: "metal", label: "Metal" }
      : { value: "cuda", label: "CUDA" };
  return [
    { value: "auto", label: en ? "Auto" : "自动" },
    accelOpt,
    { value: "cpu", label: en ? "CPU only" : "仅 CPU" },
  ];
}

export interface AccelOptionState {
  value: string;
  label: string;
  disabled: boolean;
  reason?: string;
}

export interface AccelOptionContext {
  deviceInfo: DeviceInfoResponse | null;
  configuredBackend?: string | null;
  selectedBackend?: string | null;
  engine?: string | null;
  saving?: boolean;
}

const CPU_ENGINE_NAME_RE = /(?:^|[-_/])cpu(?:[-_/.\s]|$)/i;

/**
 * 计算运行时与硬件页加速选项的置灰态与人话原因。
 * 不变量：只要 disabled === true，reason 必为非空人话说明。
 */
export function resolveAccelSegmentedOptions(
  locale: ManagerLocale,
  platformOrOs: string | undefined,
  ctx: AccelOptionContext,
): AccelOptionState[] {
  const uiLang = normalizeUiLang(locale);
  const en = uiLang === "en";
  const base = getAccelSegmentedOptions(locale, platformOrOs);
  const savingReason = en ? "Saving acceleration setting…" : "正在保存加速设置…";
  const configured = (ctx.configuredBackend || "").trim().toLowerCase();
  const selected = (ctx.selectedBackend || "").trim().toLowerCase();
  const engine = (ctx.engine || "").trim();
  const installedEngineIsCpu =
    Boolean(engine) &&
    (CPU_ENGINE_NAME_RE.test(engine) || (configured === "auto" && selected === "cpu"));

  return base.map((opt) => {
    if (ctx.saving) {
      return { ...opt, disabled: true, reason: savingReason };
    }
    if (opt.value === "cuda" && ctx.deviceInfo) {
      if (!ctx.deviceInfo.cuda) {
        const reason = ctx.deviceInfo.cuda_reason
          ? resolveError(ctx.deviceInfo.cuda_reason, uiLang).message
          : en
            ? "No compatible NVIDIA CUDA device detected."
            : "未检测到可用的 NVIDIA CUDA 设备。";
        return { ...opt, disabled: true, reason };
      }
      if (installedEngineIsCpu) {
        return {
          ...opt,
          disabled: true,
          reason: en
            ? "Current runtime is the CPU build; reinstall the CUDA runtime to enable CUDA."
            : "当前运行时为 CPU 版，需重新安装 CUDA 版运行时才能启用。",
        };
      }
    }
    if (opt.value === "metal" && ctx.deviceInfo) {
      if (!ctx.deviceInfo.metal) {
        return {
          ...opt,
          disabled: true,
          reason: en
            ? "Apple Metal is unavailable on this device."
            : "当前设备不支持 Apple Metal。",
        };
      }
      if (installedEngineIsCpu) {
        return {
          ...opt,
          disabled: true,
          reason: en
            ? "Current runtime is the CPU build; reinstall the Metal runtime to enable Metal."
            : "当前运行时为 CPU 版，需重新安装 Metal 版运行时才能启用。",
        };
      }
    }
    return { ...opt, disabled: false };
  });
}

/** 单行显卡摘要：名称 · 显存 X（可用 Y）· 驱动 Z。 */
export function formatGpuSummaryLine(
  deviceInfo: DeviceInfoResponse | null,
  lang?: string | null,
): string {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  if (!deviceInfo) return en ? "Unknown" : "未知";
  if (deviceInfo.gpu_details && deviceInfo.gpu_details.length > 0) {
    return deviceInfo.gpu_details
      .map((g) => {
        const parts: string[] = [g.name || (en ? "Unknown GPU" : "未知显卡")];
        if (g.total_bytes > 0) {
          const freeText =
            g.available_bytes > 0
              ? en
                ? ` (${formatBytes(g.available_bytes, uiLang)} free)`
                : `（可用 ${formatBytes(g.available_bytes, uiLang)}）`
              : "";
          parts.push(`${en ? "VRAM" : "显存"} ${formatBytes(g.total_bytes, uiLang)}${freeText}`);
        }
        if (g.driver) {
          parts.push(`${en ? "Driver" : "驱动"} ${g.driver}`);
        }
        return parts.join(" · ");
      })
      .join("；");
  }
  const rawGpus = (deviceInfo.gpus || []).map((g) => g.trim()).filter(Boolean);
  if (rawGpus.length > 0) return rawGpus.join("；");
  return en ? "No dedicated GPU detected" : "未检测到独立显卡";
}

/** 单行处理器与内存摘要：「24 核 · 63.75 GiB」。 */
export function formatCpuMemoryLine(
  deviceInfo: DeviceInfoResponse | null,
  lang?: string | null,
): string {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  if (!deviceInfo) return en ? "Unknown" : "未知";
  const cores =
    typeof deviceInfo.cpu_cores === "number" && deviceInfo.cpu_cores > 0
      ? en
        ? `${deviceInfo.cpu_cores} cores`
        : `${deviceInfo.cpu_cores} 核`
      : en
        ? "Unknown cores"
        : "核心数未知";
  const mem =
    typeof deviceInfo.memory_bytes === "number" && deviceInfo.memory_bytes > 0
      ? formatBytes(deviceInfo.memory_bytes, uiLang)
      : en
        ? "Unknown RAM"
        : "内存未知";
  return `${cores} · ${mem}`;
}

/** 单行系统依赖与加速不可用说明（Windows VC++ 运行库、CUDA 不可用原因）。 */
export function formatSystemNotesLine(
  deviceInfo: DeviceInfoResponse | null,
  lang?: string | null,
): string | null {
  if (!deviceInfo) return null;
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  const notes: string[] = [];
  if (deviceInfo.os === "windows") {
    notes.push(
      deviceInfo.vc_runtime
        ? en
          ? "Windows runtime: installed"
          : "Windows 运行库：已安装"
        : en
          ? "Windows runtime: missing (engine may fail to start; install Microsoft VC++ x64 Redistributable)"
          : "Windows 运行库：缺失（引擎可能无法启动，需安装微软 VC++ x64 运行库）",
    );
  }
  if (deviceInfo.os !== "darwin" && !deviceInfo.cuda && deviceInfo.cuda_reason) {
    const reason = resolveError(deviceInfo.cuda_reason, uiLang).message;
    notes.push(en ? `CUDA unavailable: ${reason}` : `CUDA 不可用：${reason}`);
  }
  return notes.length > 0 ? notes.join(" · ") : null;
}

const KNOWN_BACKEND_LABELS: Record<string, { zh: string; en: string }> = {
  cuda: { zh: "CUDA", en: "CUDA" },
  metal: { zh: "Metal", en: "Metal" },
  cpu: { zh: "仅 CPU", en: "CPU only" },
  vulkan: { zh: "Vulkan", en: "Vulkan" },
};

/**
 * 推理加速「当前实际」文案：
 * - selected 是具体后端（cuda / metal / cpu / vulkan）→ 直接输出对应人话标签；
 * - selected 为空或 auto 时按硬件检测结果推断「自动（将使用 CUDA / Metal / 仅 CPU）」；
 * - 检测中 → 「自动（检测中…）」；检测失败或硬件未知 → 「自动（未知）」。
 */
export function actualBackendLabel(
  _settingsBackend: string | undefined | null,
  selectedBackend: string | undefined | null,
  deviceInfo: DeviceInfoResponse | null,
  detectState: DeviceDetectState,
  lang?: string | null,
): string {
  const en = normalizeUiLang(lang) === "en";
  const selected = (selectedBackend || "").trim().toLowerCase();
  const known = KNOWN_BACKEND_LABELS[selected];
  if (known) {
    return en ? known.en : known.zh;
  }
  if (!selected || selected === "auto" || selected.includes("auto")) {
    if (!deviceInfo) {
      if (detectState === "detecting") {
        return en ? "Auto (detecting…)" : "自动（检测中…）";
      }
      return en ? "Auto (unknown)" : "自动（未知）";
    }
    const inferred = accelBadge(deviceInfo, detectState, lang).label;
    if (en) {
      return `Auto (will use ${inferred})`;
    }
    const sep = /^[A-Za-z0-9]/.test(inferred) ? " " : "";
    return `自动（将使用${sep}${inferred}）`;
  }
  return en ? "Unknown" : "未知";
}

export interface RuntimeFailureSettings {
  engine?: string | null;
  engine_version?: string | null;
  backend?: string | null;
  selected_backend?: string | null;
}

/** 运行时当前版本文案：已装有版本显示版本；已装无版本写「已安装 · 版本 —」；未装写「未安装」。 */
export function formatRuntimeVersionLabel(
  settings: Pick<RuntimeFailureSettings, "engine" | "engine_version"> | null | undefined,
  lang?: string | null,
): string {
  const en = normalizeUiLang(lang) === "en";
  if (!(settings?.engine || "").trim()) {
    return en ? "Not installed" : "未安装";
  }
  const version = (settings?.engine_version || "").trim();
  if (version) return version;
  return en ? "Installed · version —" : "已安装 · 版本 —";
}

export interface RuntimeFailureView {
  reason: string;
  impact: string;
  primaryAction: "fallback-cpu" | "retry";
  canFallbackCpu: boolean;
  /** 已是 CPU 版本时，重试是否可能成功；false 时故障条不给重试按钮。 */
  retryable: boolean;
  primaryLabel: string;
  assetId: string;
  detail?: string;
}

/** 运行时安装失败时的 FaultBanner 文案与主操作（区分已装/未装、OCR 任务与是否已为 CPU 失败；不再从 asset_id 猜 CPU）。 */
/** 去掉错误词典里「可改用 CPU 版本，或…」/「Try the CPU build or …」这类建议，只在不能改用 CPU 时用。 */
export function stripCpuSuggestion(message: string): string {
  return message
    .replace(/可改用 ?CPU ?版本，或/, "可")
    .replace(/[；，]?可改用 ?CPU[^；。]*/, "")
    .replace(/Try the CPU build or /, "")
    .replace(/,? ?or (?:switch to|use) the CPU (?:build|backend)/i, "")
    .replace(/w(ait for a new release)/, (_m, rest) => "W" + rest);
}

export function runtimeFailureView(
  op: OperationItem | undefined,
  settings: RuntimeFailureSettings | null | undefined,
  lang?: string | null,
): RuntimeFailureView | null {
  if (!op || (op.state !== "failed" && op.state !== "interrupted")) {
    return null;
  }
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  const assetId = (op.asset_id || "").trim();
  const detail = op.detail?.trim() || (op.error?.includes(":") ? op.error : undefined);
  if (op.kind === "ocr_install") {
    return {
      reason: formatOcrFailureMessage(op.error, uiLang),
      impact: en
        ? "Image and screenshot translation require the local OCR engine."
        : "未安装本地 OCR 引擎前无法使用图片与截图翻译",
      primaryAction: "retry",
      canFallbackCpu: false,
      retryable: isRetryableInstallError(op.error),
      primaryLabel: en ? "Retry" : "重试",
      assetId,
      detail,
    };
  }
  const opBackend = (op.backend || "").trim().toLowerCase();
  const settingsBackend = (settings?.backend || "").trim().toLowerCase();
  const resolvedBackend = (settings?.selected_backend || "").trim().toLowerCase();
  const effectiveBackend =
    opBackend && opBackend !== "auto"
      ? opBackend
      : resolvedBackend && resolvedBackend !== "auto"
        ? resolvedBackend
        : settingsBackend;
  const failedIsCpu = effectiveBackend === "cpu";
  // 用户当前已选/实际就是 CPU 时，「改用 CPU」毫无意义（WL 条目 4）：按钮与文案里的建议都去掉。
  const userOnCpu = settingsBackend === "cpu" || resolvedBackend === "cpu";
  const canFallbackCpu = !failedIsCpu && !userOnCpu;
  const installed = Boolean((settings?.engine || "").trim());
  const rawVersion = (settings?.engine_version || "").trim();
  const versionLabel = rawVersion
    ? rawVersion.startsWith("v")
      ? rawVersion
      : `v${rawVersion}`
    : "";
  const rawReason = op.error ? resolveError(op.error, uiLang).message : "";
  const reason = rawReason
    ? canFallbackCpu
      ? rawReason
      : stripCpuSuggestion(rawReason)
    : en
      ? "Runtime installation failed."
      : "运行时安装失败。";
  const impact = installed
    ? versionLabel
      ? en
        ? `Update failed. Current version ${versionLabel} remains usable.`
        : `更新失败，当前版本 ${versionLabel} 仍可继续使用`
      : en
        ? "Update failed. Current installed version remains usable."
        : "更新失败，当前已安装版本仍可继续使用"
    : en
      ? "Local models cannot start until a runtime is installed."
      : "未安装运行时前无法启动本地模型";
  const primaryAction = canFallbackCpu ? "fallback-cpu" : "retry";
  const primaryLabel = canFallbackCpu
    ? en
      ? "Install CPU version instead"
      : "改用 CPU 版本安装"
    : en
      ? "Retry"
      : "重试";
  return {
    reason,
    impact,
    primaryAction,
    canFallbackCpu,
    retryable: isRetryableInstallError(op.error),
    primaryLabel,
    assetId,
    detail,
  };
}
