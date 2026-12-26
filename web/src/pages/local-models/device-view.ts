import { formatBytes, normalizeUiLang, resolveError } from "@shared/design-system/errors";
import { formatBackend, type ManagerLocale } from "../../i18n";
import type { DeviceInfoResponse, OperationItem } from "../../types";
import { humanizePlatform } from "../../format";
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
          ? "VC++ runtime (vcruntime140): installed"
          : "VC++ 运行库（vcruntime140）：已安装"
        : en
          ? "VC++ runtime (vcruntime140): missing — install Microsoft VC++ x64 Redistributable if startup fails"
          : "VC++ 运行库（vcruntime140）：缺失，若启动失败请安装微软 VC++ x64 运行库",
    );
  }
  if (deviceInfo.os !== "darwin" && !deviceInfo.cuda && deviceInfo.cuda_reason) {
    const reason = resolveError(deviceInfo.cuda_reason, uiLang).message;
    notes.push(en ? `CUDA unavailable: ${reason}` : `CUDA 不可用：${reason}`);
  }
  return notes.length > 0 ? notes.join(" · ") : null;
}

export interface RuntimeInstallFailureView {
  reason: string;
  impact: string;
  canFallbackCpu: boolean;
  detail?: string;
}

/** 运行时安装失败时的 FaultBanner 文案与是否提供「改用 CPU 版本安装」。 */
export function runtimeInstallFailureView(
  op: OperationItem | undefined,
  platform: string | undefined,
  selectedBackend: string | undefined,
  lang?: string | null,
): RuntimeInstallFailureView | null {
  if (!op || (op.state !== "failed" && op.state !== "interrupted")) {
    return null;
  }
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  const platformText = humanizePlatform(platform, uiLang);
  const backendUpper = (selectedBackend || "auto").toUpperCase();
  const reason = op.error
    ? resolveError(op.error, uiLang).message
    : en
      ? `No compatible runtime build found for ${platformText} · ${backendUpper}.`
      : `运行时安装失败（${platformText} · ${backendUpper}）。`;
  const impact = en
    ? "Local models cannot start until a runtime is installed."
    : "未安装运行时前无法启动本地模型；云端渠道不受影响。";
  const detail = op.detail?.trim() || (op.error?.includes(":") ? op.error : undefined);
  return {
    reason,
    impact,
    canFallbackCpu: selectedBackend !== "cpu",
    detail,
  };
}
