import { formatBytes, formatDuration } from "@shared/design-system/format";
import { normalizeUiLang, resolveError } from "@shared/design-system/errors";
import { extractLatestInstallOp } from "../../deployment-ops";
import { humanizeBackend } from "../../format";
import { formatRuntimeState, formatStage, type ManagerLocale } from "../../i18n";
import { formatOperationStep } from "../../operation-labels";
import type { CatalogAsset, DeploymentView, DeviceInfoResponse, OperationItem, StatusResponse } from "../../types";
import type { StatusState } from "../../ui/status-text";
import { humanizeModelName } from "../../model-names";
import {
  describeInstanceFailure,
  type InstanceFailureAction,
} from "./instance-failure";

export {
  describeInstanceFailure,
  type DescribeInstanceFailureOptions,
  type FaultActionKind,
  type InstanceFailureAction,
  type InstanceFailureDescription,
} from "./instance-failure";

export type InstancePrimaryAction = "start" | "stop" | "abort" | "reason" | "get-model";

export interface InstanceActionContext {
  runtimeReady: boolean;
  prepRunning?: boolean;
  hasModel?: boolean;
}

/**
 * 计算实例行的唯一随状态变化主操作。
 * 优先级：运行中→stop，启动/加载/准备中→abort，故障/冷却→reason，缺运行时或模型→get-model，其余→start。
 */
export function instancePrimaryAction(
  dep: Pick<DeploymentView, "model" | "status">,
  ctx: InstanceActionContext,
): InstancePrimaryAction {
  const st = dep.status.state;
  if (st === "running") return "stop";
  if (st === "starting" || st === "loading" || ctx.prepRunning) return "abort";
  if (st === "failed" || st === "cooldown") return "reason";
  const hasModel = ctx.hasModel !== undefined ? ctx.hasModel : Boolean(dep.model);
  if (!ctx.runtimeReady || !hasModel) return "get-model";
  return "start";
}

export function instancePrimaryActionLabel(
  action: InstancePrimaryAction,
  lang?: string | null,
): string {
  const en = normalizeUiLang(lang) === "en";
  switch (action) {
    case "stop":
      return en ? "Stop" : "停止";
    case "abort":
      return en ? "Cancel" : "取消";
    case "reason":
      return en ? "View reason" : "查看原因";
    case "get-model":
      return en ? "Get model" : "去模型库下载";
    case "start":
      return en ? "Start" : "启动";
  }
}

export function isInstanceFaultState(dep: Pick<DeploymentView, "status">): boolean {
  return dep.status.state === "failed" || dep.status.state === "cooldown";
}

export interface LocalModelsTabBadges {
  instances: { count: number; tone?: "fault" };
  runtime?: { count: number; tone: "fault" };
}

/**
 * 本地模型页签角标口径：
 * - 实例标签有故障实例时，count=故障实例数、tone="fault"；无故障时 count=实例总数、不设 tone。
 * - 运行时安装失败/中断时，红标挂在「运行时与硬件」标签（count=1, tone="fault"），不挂实例标签。
 */
export function localModelsTabBadges(
  data: Pick<StatusResponse, "deployments" | "operations">,
): LocalModelsTabBadges {
  const faultCount = data.deployments.filter((d) => isInstanceFaultState(d)).length;
  const instances =
    faultCount > 0
      ? { count: faultCount, tone: "fault" as const }
      : { count: data.deployments.length, tone: undefined };
  const engineInstallOp = extractLatestInstallOp(data.operations, "engine");
  const runtimeFailed =
    engineInstallOp?.state === "failed" || engineInstallOp?.state === "interrupted";
  return {
    instances,
    runtime: runtimeFailed ? { count: 1, tone: "fault" } : undefined,
  };
}

export function isInstanceBusyState(dep: Pick<DeploymentView, "status">): boolean {
  return (
    dep.status.state === "running" ||
    dep.status.state === "starting" ||
    dep.status.state === "loading"
  );
}

/** 实例名下第二行：「HY-MT 1.8B · CUDA」或「未选择模型」。 */
export function formatInstanceSubtitle(
  dep: Pick<DeploymentView, "model" | "backend" | "status">,
  locale: ManagerLocale,
): string {
  const en = normalizeUiLang(locale) === "en";
  const modelText = dep.model?.trim()
    ? humanizeModelName(dep.model, locale)
    : en
      ? "No model selected"
      : "未选择模型";
  const backendText = humanizeBackend(
    dep.status.backend || dep.backend,
    undefined,
    locale,
  );
  return dep.model?.trim() ? `${modelText} · ${backendText}` : modelText;
}

export interface InstanceStatusView {
  state: StatusState;
  label: string;
  detail: string;
  needsModelLink: boolean;
  failureAction?: InstanceFailureAction;
}

/** 计算状态列的状态文字与第二行人话说明。 */
export function instanceStatusView(
  dep: DeploymentView,
  opts: {
    locale: ManagerLocale;
    runtimeReady: boolean;
    hasEngine: boolean;
    deviceInfo?: DeviceInfoResponse | null;
    prepOp?: OperationItem;
    fallbackOp?: OperationItem;
    nowMs?: number;
  },
): InstanceStatusView {
  const { locale, runtimeReady, hasEngine, deviceInfo, prepOp, fallbackOp, nowMs = Date.now() } = opts;
  const uiLang = normalizeUiLang(locale);
  const en = uiLang === "en";
  const st = dep.status.state;
  const isPrepRunning = prepOp?.state === "running";
  const isFallbackRunning = fallbackOp?.state === "running";

  if (st === "running") {
    let uptime = "";
    if (dep.status.started_at) {
      const startMs = Date.parse(dep.status.started_at);
      if (Number.isFinite(startMs) && nowMs >= startMs) {
        uptime = formatDuration(nowMs - startMs, uiLang);
      }
    }
    const label = uptime
      ? `${formatRuntimeState(locale, "running")} · ${uptime}`
      : formatRuntimeState(locale, "running");
    const detail =
      dep.idle_minutes > 0
        ? en
          ? `Auto-stops after ${dep.idle_minutes} min idle`
          : `空闲 ${dep.idle_minutes} 分钟后自动停止`
        : en
          ? "Kept resident (no auto-stop)"
          : "常驻，不自动停止";
    return { state: "ok", label, detail, needsModelLink: false };
  }

  if (st === "starting" || st === "loading") {
    const label = formatStage(locale, dep.status.stage) || formatRuntimeState(locale, st);
    return { state: "active", label, detail: "", needsModelLink: false };
  }

  if (isPrepRunning && prepOp) {
    const label =
      formatOperationStep(prepOp.step, uiLang) || formatRuntimeState(locale, "loading");
    return { state: "active", label, detail: "", needsModelLink: false };
  }

  if (isFallbackRunning) {
    return {
      state: "active",
      label: en ? "Switching to CPU…" : "正在切换至 CPU…",
      detail: "",
      needsModelLink: false,
    };
  }

  if (st === "failed" || st === "cooldown") {
    const described = describeInstanceFailure(dep.status, uiLang, {
      deviceInfo,
      backend: dep.backend,
    });
    const reason = described
      ? described.message
      : dep.status.error
        ? resolveError(dep.status.error, uiLang).message
        : formatRuntimeState(locale, st);
    const failureAction = described?.actions.find((a) => Boolean(a.route));
    return {
      state: "fault",
      label: formatRuntimeState(locale, st),
      detail: reason,
      needsModelLink: false,
      failureAction,
    };
  }

  if (st === "stopping") {
    return {
      state: "attention",
      label: formatRuntimeState(locale, "stopping"),
      detail: "",
      needsModelLink: false,
    };
  }

  // stopped
  if (!hasEngine) {
    return {
      state: "off",
      label: formatRuntimeState(locale, "stopped"),
      detail: en ? "Runtime not installed" : "未安装推理运行时",
      needsModelLink: true,
    };
  }
  if (!dep.model || !runtimeReady) {
    return {
      state: "off",
      label: formatRuntimeState(locale, "stopped"),
      detail: en ? "No model yet" : "还没有模型",
      needsModelLink: true,
    };
  }
  const idleNote =
    dep.idle_minutes > 0
      ? en
        ? `Auto-stops after ${dep.idle_minutes} min idle`
        : `空闲 ${dep.idle_minutes} 分钟后自动停止`
      : en
        ? "Kept resident (no auto-stop)"
        : "常驻，不自动停止";
  return {
    state: "off",
    label: formatRuntimeState(locale, "stopped"),
    detail: idleNote,
    needsModelLink: false,
  };
}

/** 估算实例显存/内存占用文案；仅运行/启动/加载态展示预计值，其余或未知显示「—」。 */
export function formatInstanceFootprint(
  dep: Pick<DeploymentView, "model" | "model_version" | "backend" | "status">,
  installedModels: readonly CatalogAsset[],
  lang?: string | null,
): string {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  const st = dep.status.state;
  if (st !== "running" && st !== "starting" && st !== "loading") {
    return "—";
  }
  if (!dep.model) return "—";
  const matched = installedModels.find(
    (m) =>
      m.id === dep.model &&
      (!dep.model_version || m.version === dep.model_version),
  );
  if (!matched || !Number.isFinite(matched.size) || matched.size <= 0) {
    return "—";
  }
  const baseWeight = matched.format === "safetensors" ? matched.size / 3 : matched.size;
  const estimated = baseWeight * 1.25 + 512 * 1024 * 1024;
  const backend = (dep.status.backend || dep.backend || "").toLowerCase();
  const isCpu = backend === "cpu";
  const sizeText = formatBytes(estimated, uiLang);
  if (en) {
    return `Est. ${sizeText} (${isCpu ? "RAM" : "VRAM"})`;
  }
  return `预计 ${sizeText}（${isCpu ? "内存" : "显存"}）`;
}

export interface InstanceValueCell {
  text: string;
  title?: string;
  missing: boolean;
}

function missingValueCell(lang?: string | null): InstanceValueCell {
  const en = normalizeUiLang(lang) === "en";
  return {
    text: "—",
    title: en ? "No data" : "暂无数据",
    missing: true,
  };
}

/** 估算实例显存/内存占用单元格：缺失统一显示「—」并带「暂无数据」悬停提示。 */
export function formatInstanceFootprintCell(
  dep: Pick<DeploymentView, "model" | "model_version" | "backend" | "status">,
  installedModels: readonly CatalogAsset[],
  lang?: string | null,
): InstanceValueCell {
  const text = formatInstanceFootprint(dep, installedModels, lang);
  if (text === "—") return missingValueCell(lang);
  return { text, missing: false };
}

/** 实例端口文案：有有效 port 显示真实端口，缺失统一显示「—」（不混写「未知」）。 */
export function formatInstancePort(
  dep: Pick<DeploymentView, "port" | "status">,
  _lang?: string | null,
): string {
  if (typeof dep.port === "number" && Number.isFinite(dep.port) && dep.port > 0) {
    return String(Math.trunc(dep.port));
  }
  return "—";
}

/** 实例端口单元格：缺失统一显示「—」并带「暂无数据」悬停提示。 */
export function formatInstancePortCell(
  dep: Pick<DeploymentView, "port" | "status">,
  lang?: string | null,
): InstanceValueCell {
  const text = formatInstancePort(dep, lang);
  if (text === "—") return missingValueCell(lang);
  return { text, title: undefined, missing: false };
}

export interface InstanceFormValues {
  id: string;
  modelKey: string;
  backend: string;
  autoStart: boolean;
  idleMinutes: number;
  recommend: boolean;
  context: number;
  sequences: number;
  gpuLayers: number;
  gpuUtil: number;
  kvCache: string;
  isq: string;
  batchTokens: number;
}

export function createInstanceFormSnapshot(opts: {
  isCreateMode: boolean;
  editingDep: DeploymentView | null;
  installedModels: readonly CatalogAsset[];
  defaultBackend: string;
  defaultIdleMinutes: number;
}): InstanceFormValues {
  const { isCreateMode, editingDep, installedModels, defaultBackend, defaultIdleMinutes } = opts;
  if (isCreateMode || !editingDep) {
    const firstModel = installedModels[0];
    return {
      id: "",
      modelKey: firstModel ? `${firstModel.id}@${firstModel.version}` : "",
      backend: defaultBackend || "auto",
      autoStart: true,
      idleMinutes: defaultIdleMinutes,
      recommend: false,
      context: 4096,
      sequences: 1,
      gpuLayers: 0,
      gpuUtil: 0,
      kvCache: "",
      isq: "",
      batchTokens: 0,
    };
  }
  const matchedInstalled =
    installedModels.find(
      (m) =>
        m.id === editingDep.model &&
        (!editingDep.model_version || m.version === editingDep.model_version),
    ) || null;
  const modelKey = matchedInstalled
    ? `${matchedInstalled.id}@${matchedInstalled.version}`
    : editingDep.model
      ? editingDep.model_version
        ? `${editingDep.model}@${editingDep.model_version}`
        : editingDep.model
      : "";
  return {
    id: editingDep.id,
    modelKey,
    backend: editingDep.backend || "auto",
    autoStart: editingDep.auto_start,
    idleMinutes: editingDep.idle_minutes ?? defaultIdleMinutes,
    recommend: false,
    context: editingDep.tuning?.context || 0,
    sequences: editingDep.tuning?.sequences || 0,
    gpuLayers: editingDep.tuning?.gpu_layers || 0,
    gpuUtil: editingDep.tuning?.gpu_memory_utilization || 0,
    kvCache: editingDep.tuning?.kv_cache || "",
    isq: editingDep.tuning?.isq || "",
    batchTokens: editingDep.tuning?.batch_tokens || 0,
  };
}

/** 抽屉未保存判定：字段改了再改回原值必须返回 false。 */
export function isInstanceFormDirty(
  initial: InstanceFormValues | null,
  current: InstanceFormValues,
): boolean {
  if (!initial) return false;
  return (
    initial.id !== current.id ||
    initial.modelKey !== current.modelKey ||
    initial.backend !== current.backend ||
    initial.autoStart !== current.autoStart ||
    initial.idleMinutes !== current.idleMinutes ||
    initial.recommend !== current.recommend ||
    initial.context !== current.context ||
    initial.sequences !== current.sequences ||
    initial.gpuLayers !== current.gpuLayers ||
    initial.gpuUtil !== current.gpuUtil ||
    initial.kvCache !== current.kvCache ||
    initial.isq !== current.isq ||
    initial.batchTokens !== current.batchTokens
  );
}

export interface InstanceFormErrors {
  id?: string;
  modelKey?: string;
  kvCache?: string;
  idleMinutes?: string;
}

const INSTANCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const KV_CACHE_RE = /^\d+(?:MiB|GiB|tokens)$/;

export function validateInstanceForm(
  values: InstanceFormValues,
  opts: { isDefault: boolean; lang?: string | null },
): InstanceFormErrors {
  const en = normalizeUiLang(opts.lang) === "en";
  const errors: InstanceFormErrors = {};
  if (!opts.isDefault) {
    const cleanId = values.id.trim();
    if (cleanId === "default" || cleanId === "new") {
      errors.id = en
        ? 'ID cannot be "default" or "new".'
        : "实例 ID 不能为 default 或 new。";
    } else if (!cleanId || !INSTANCE_ID_RE.test(cleanId)) {
      errors.id = en
        ? "Start with a letter or digit; only letters, digits, '.', '_' or '-' (max 96)."
        : "以字母或数字开头，仅含字母、数字、. _ -（最长 96 位）。";
    }
  }
  const [model] = values.modelKey.split("@");
  if (!model || !model.trim()) {
    errors.modelKey = en ? "Select a local model." : "请选择一个本地模型。";
  }
  const kv = values.kvCache.trim();
  if (kv && !KV_CACHE_RE.test(kv)) {
    errors.kvCache = en
      ? "Use a number followed by MiB, GiB, or tokens (e.g. 512MiB)."
      : "格式需为数字加 MiB、GiB 或 tokens（如 512MiB）。";
  }
  if (
    !Number.isFinite(values.idleMinutes) ||
    values.idleMinutes < 0 ||
    values.idleMinutes > 1440
  ) {
    errors.idleMinutes = en
      ? "Enter a value between 0 and 1440 minutes."
      : "请输入 0 到 1440 之间的分钟数。";
  }
  return errors;
}
