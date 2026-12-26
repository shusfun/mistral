import { normalizeUiLang, resolveError } from "@shared/design-system/errors";
import type { DeviceInfoResponse, RouteId, RuntimeState } from "../../types";

export type FaultActionKind =
  | "retry"
  | "open-logs"
  | "open-settings-advanced"
  | "open-local-models"
  | "open-runtime";

export interface InstanceFailureAction {
  kind: FaultActionKind;
  label: string;
  route?: RouteId;
  subPath?: string;
}

export interface InstanceFailureDescription {
  message: string;
  category?: string;
  actions: InstanceFailureAction[];
  allowFallbackCpu: boolean;
  allowRetry: boolean;
}

export interface DescribeInstanceFailureOptions {
  deviceInfo?: DeviceInfoResponse | null;
  backend?: string | null;
}

function openLogsAction(en: boolean): InstanceFailureAction {
  return {
    kind: "open-logs",
    label: en ? "View logs" : "查看日志",
    route: "tasks",
    subPath: "logs/engine",
  };
}

function openModelsAction(en: boolean): InstanceFailureAction {
  return {
    kind: "open-local-models",
    label: en ? "Open Model Library" : "去模型库",
    route: "local-models",
    subPath: "models",
  };
}

function openRuntimeAction(en: boolean): InstanceFailureAction {
  return {
    kind: "open-runtime",
    label: en ? "Open Runtime" : "去运行时安装",
    route: "local-models",
    subPath: "runtime",
  };
}

function retryAction(en: boolean): InstanceFailureAction {
  return {
    kind: "retry",
    label: en ? "Retry" : "重试",
  };
}

function describeByCategory(
  category: string,
  en: boolean,
  onCpu: boolean,
  vcRuntime: boolean | undefined,
): InstanceFailureDescription | null {
  switch (category) {
    case "out_of_memory":
      return {
        category,
        message: en
          ? onCpu
            ? "Out of memory: close memory-heavy apps or switch to a smaller quantization."
            : "Out of GPU memory: close VRAM-heavy apps, use a smaller quantization, or switch to CPU."
          : onCpu
            ? "内存不足：请关闭占用内存的程序，或降低量化档位。"
            : "显存不足：请关闭占用显存的程序、降低量化档位，或改用 CPU 后端。",
        actions: [],
        allowFallbackCpu: !onCpu,
        allowRetry: false,
      };
    case "driver_too_old":
      return {
        category,
        message: en
          ? onCpu
            ? "GPU driver is too old: update your graphics driver."
            : "GPU driver is too old: update your graphics driver, or switch to CPU."
          : onCpu
            ? "显卡驱动版本过低：请更新显卡驱动。"
            : "显卡驱动版本过低：请更新显卡驱动，或临时切换到 CPU 后端。",
        actions: [],
        allowFallbackCpu: !onCpu,
        allowRetry: false,
      };
    case "model_corrupt":
      return {
        category,
        message: en
          ? "Model file is corrupted: delete it in Model Library and download again."
          : "模型文件损坏：请前往模型库删除当前模型后重新下载。",
        actions: [openModelsAction(en)],
        allowFallbackCpu: false,
        allowRetry: false,
      };
    case "port_conflict":
      return {
        category,
        message: en
          ? "Port conflict: the local port is used by another process. Close it and retry."
          : "端口冲突：本地端口被其他程序占用，请关闭占用进程后重试。",
        actions: [retryAction(en)],
        allowFallbackCpu: false,
        allowRetry: true,
      };
    case "engine_missing":
      return {
        category,
        message: en
          ? "Inference engine binary not found. Reinstall the runtime for this backend."
          : "未找到推理引擎文件，请重新安装对应后端的运行时。",
        actions: [openRuntimeAction(en)],
        allowFallbackCpu: false,
        allowRetry: false,
      };
    case "model_not_installed":
      return {
        category,
        message: en
          ? "Engine or model is not installed yet. Download a model in Model Library first."
          : "尚未安装引擎或模型，请先前往模型库完成安装。",
        actions: [openModelsAction(en)],
        allowFallbackCpu: false,
        allowRetry: false,
      };
    case "model_load_timeout":
      return {
        category,
        message: en
          ? onCpu
            ? "Model loading timed out: try a smaller quantization and retry."
            : "Model loading timed out: try a smaller quantization or switch to CPU and retry."
          : onCpu
            ? "模型加载超时：可改用更小量化档位后重试。"
            : "模型加载超时：可改用更小量化档位或切换到 CPU 重试。",
        actions: [retryAction(en)],
        allowFallbackCpu: !onCpu,
        allowRetry: true,
      };
    case "engine_start_failed": {
      if (vcRuntime === false) {
        return {
          category,
          message: en
            ? "Failed to launch the inference engine process. Windows VC++ x64 Redistributable appears missing; install it and retry, or check the run logs."
            : "推理引擎进程启动失败，检测到 Windows 运行库缺失，请安装微软 VC++ x64 运行库后重试，或在运行日志查看原因。",
          actions: [openLogsAction(en), retryAction(en)],
          allowFallbackCpu: !onCpu,
          allowRetry: true,
        };
      }
      return {
        category,
        message: en
          ? "Failed to launch the inference engine process. Check the run logs for details, or check if security software blocked it."
          : "推理引擎进程启动失败，可在运行日志查看原因，或检查防病毒软件拦截。",
        actions: [openLogsAction(en)],
        allowFallbackCpu: !onCpu,
        allowRetry: false,
      };
    }
    case "engine_exited":
      return {
        category,
        message: en
          ? onCpu
            ? "Engine exited unexpectedly. Check the run logs for details."
            : "Engine exited unexpectedly. Check the run logs for details, or switch to CPU."
          : onCpu
            ? "引擎异常退出：可在运行日志查看原因。"
            : "引擎异常退出：可在运行日志查看原因，或改用 CPU。",
        actions: [openLogsAction(en)],
        allowFallbackCpu: !onCpu,
        allowRetry: false,
      };
    default:
      return null;
  }
}

/**
 * 推导实例失败文案与后续动作。
 * 优先级：last_failure.category 映射 → last_failure.summary → 错误码字典。
 */
export function describeInstanceFailure(
  status: Pick<RuntimeState, "error" | "backend" | "last_failure"> | null | undefined,
  lang?: string | null,
  opts?: DescribeInstanceFailureOptions,
): InstanceFailureDescription | null {
  if (!status) return null;
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  const effectiveBackend = (status.backend || opts?.backend || "").trim().toLowerCase();
  const onCpu = effectiveBackend === "cpu";
  const vcRuntime = opts?.deviceInfo?.vc_runtime;
  const category = (status.last_failure?.category || "").trim();
  const code = (status.last_failure?.code || status.error || "").trim();

  if (category) {
    const byCategory = describeByCategory(category, en, onCpu, vcRuntime);
    if (byCategory) return byCategory;
  }

  const summary = (status.last_failure?.summary || "").trim();
  if (summary) {
    const actions: InstanceFailureAction[] = [];
    if (/运行日志|查看日志|日志查看|\blogs?\b/i.test(summary)) {
      actions.push(openLogsAction(en));
    }
    if (!/重试不会成功|无法重试|retry won'?t help/i.test(summary) && /重试|\bretry\b/i.test(summary)) {
      actions.push(retryAction(en));
    }
    return {
      category: category || undefined,
      message: summary,
      actions,
      allowFallbackCpu: !onCpu && /cpu/i.test(summary),
      allowRetry: actions.some((a) => a.kind === "retry"),
    };
  }

  if (!code) return null;

  // 若未带 last_failure.category，engine_start_failed / engine_exited 仍复用类别规则避免误报运行库或无效 CPU 建议。
  const byCode = describeByCategory(code.split(":")[0], en, onCpu, vcRuntime);
  if (byCode) return byCode;

  const message = resolveError(code, uiLang).message;
  return {
    category: category || undefined,
    message,
    actions: /运行日志|查看日志|日志查看|\blogs?\b/i.test(message) ? [openLogsAction(en)] : [],
    allowFallbackCpu: !onCpu,
    allowRetry: false,
  };
}
