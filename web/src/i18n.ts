import type { UiLang } from "@shared/design-system";

export type ManagerLocale = "zh-CN" | "en-US";

export function toUiLang(locale?: string | null): UiLang {
  return (locale || "").toLowerCase().startsWith("en") ? "en" : "zh-CN";
}

export function normalizeManagerLocale(raw?: string | null): ManagerLocale {
  return (raw || "").toLowerCase().startsWith("en") ? "en-US" : "zh-CN";
}

const DICT = {
  "zh-CN": {
    workspaceSubtitle: "本地模型与桌面翻译工作台",
    navOverview: "概览",
    navTranslate: "翻译工作台",
    navInstances: "部署实例",
    navModels: "模型与运行时",
    navChannels: "渠道",
    navCache: "缓存",
    navDevice: "硬件与后端",
    navConnection: "客户端与 API",
    navActivity: "任务记录",
    navUpdates: "更新与设置",
    connected: "已连接",
    connecting: "连接中",
    unauthorized: "待鉴权",
    stoppedManager: "已退出",
    minimizeWindow: "最小化窗口",
    maximizeWindow: "最大化或还原窗口",
    closeWindow: "隐藏到托盘",
    chooseLangTitle: "选择界面语言 / Choose Interface Language",
    chooseLangDesc: "随时可在「更新与设置」中切换界面语言。",
    loginTitle: "连接到本机 mistral",
    loginHint:
      "请从系统托盘选「在浏览器中打开管理台」（自动一次性免密登录），或在桌面端「客户端与 API」页复制访问 Token。",
    tokenLabel: "访问 Token",
    connectBtn: "连接管理器",
    cancelBtn: "取消",

    // Runtime & Operation States (M-12, M-32)
    state_stopped: "已停止",
    state_starting: "启动中",
    state_loading: "加载模型中",
    state_running: "运行中",
    state_stopping: "停止中",
    state_failed: "失败",
    state_cooldown: "崩溃冷却保护",
    state_uninstalled: "待安装资产",
    state_success: "已完成",
    state_cancelled: "已取消",
    state_interrupted: "重启中断",

    // Runtime Loading Stages (M-R1)
    stage_starting_process: "正在拉起推理子进程",
    stage_loading_weights: "正在加载模型权重到内存/显存",
    stage_warming_up: "正在建立推理服务监听",

    // Backends & Sources (M-35)
    backend_auto: "自动选择（Auto）",
    backend_cpu: "CPU 通用推理",
    backend_cuda: "NVIDIA CUDA 加速",
    backend_metal: "Apple Metal 加速",
    source_official: "官方 Release",
    source_supplement: "签名补充构建",
    source_huggingface: "Hugging Face",
    source_local: "本地导入",

    // Units & Fallbacks (M-34)
    unknown: "未知",
    available: "可用",
    unavailable: "不可用",
    suitable: "流畅适配",
    tight: "内存偏紧",
    unsuitable: "超出可用内存",
  },
  "en-US": {
    workspaceSubtitle: "Local Model & Desktop Translation Workbench",
    navOverview: "Overview",
    navTranslate: "Translate",
    navInstances: "Deployments",
    navModels: "Models & Runtime",
    navChannels: "Channels",
    navCache: "Cache",
    navDevice: "Device & Backend",
    navConnection: "Clients & API",
    navActivity: "Activity",
    navUpdates: "Updates & Settings",
    connected: "Connected",
    connecting: "Connecting",
    unauthorized: "Locked",
    stoppedManager: "Stopped",
    minimizeWindow: "Minimize window",
    maximizeWindow: "Maximize or restore window",
    closeWindow: "Hide to system tray",
    chooseLangTitle: "Choose Interface Language / 选择界面语言",
    chooseLangDesc: "You can switch the interface language anytime in Updates & Settings.",
    loginTitle: "Connect to Local mistral",
    loginHint:
      "Choose 'Open console in browser' from the system tray for automatic sign-in, or copy the access token from the Clients & API page in the desktop app.",
    tokenLabel: "Access Token",
    connectBtn: "Connect",
    cancelBtn: "Cancel",

    state_stopped: "Stopped",
    state_starting: "Starting",
    state_loading: "Loading model",
    state_running: "Running",
    state_stopping: "Stopping",
    state_failed: "Failed",
    state_cooldown: "Crash cooldown",
    state_uninstalled: "Not installed",
    state_success: "Completed",
    state_cancelled: "Cancelled",
    state_interrupted: "Interrupted",

    stage_starting_process: "Spawning engine process",
    stage_loading_weights: "Loading weights into RAM/VRAM",
    stage_warming_up: "Warming up HTTP server",

    backend_auto: "Auto",
    backend_cpu: "CPU",
    backend_cuda: "NVIDIA CUDA",
    backend_metal: "Apple Metal",
    source_official: "Official Release",
    source_supplement: "Signed Supplement",
    source_huggingface: "Hugging Face",
    source_local: "Local Import",

    unknown: "Unknown",
    available: "Available",
    unavailable: "Unavailable",
    suitable: "Suitable",
    tight: "Tight memory",
    unsuitable: "Insufficient memory",
  },
} as const;

export type DictKey = keyof (typeof DICT)["zh-CN"];

export function t(locale: ManagerLocale, key: DictKey): string {
  return DICT[locale][key] || DICT["zh-CN"][key] || key;
}

export function formatRuntimeState(locale: ManagerLocale, state?: string): string {
  if (!state) return t(locale, "unknown");
  const k = `state_${state}` as DictKey;
  return k in DICT[locale] ? DICT[locale][k] : state;
}

export function formatStage(locale: ManagerLocale, stage?: string): string {
  if (!stage) return "";
  const k = `stage_${stage}` as DictKey;
  return k in DICT[locale] ? DICT[locale][k] : stage;
}

export function formatBackend(locale: ManagerLocale, backend?: string): string {
  if (!backend) return t(locale, "unknown");
  const k = `backend_${backend.toLowerCase()}` as DictKey;
  return k in DICT[locale] ? DICT[locale][k] : backend.toUpperCase();
}

export function formatAssetSource(locale: ManagerLocale, source?: string): string {
  if (!source) return "";
  const k = `source_${source.toLowerCase()}` as DictKey;
  return k in DICT[locale] ? DICT[locale][k] : source;
}
