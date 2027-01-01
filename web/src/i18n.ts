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
    workspaceSubtitle: "mistral 翻译工作台（二阶段回退页）",
    navTranslate: "翻译",
    navLocalModels: "原始引擎 /ui",
    navGlossary: "词库包上传",
    connected: "已连接",
    connecting: "连接中",
    unauthorized: "待鉴权",
    loginTitle: "连接到本机 mistral",
    loginHint:
      "请从 Berth 原生插件「连接与 API」页复制本机访问 Token 并粘贴到下方。",
    tokenLabel: "访问 Token",
    connectBtn: "连接服务",
    cancelBtn: "取消",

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

    unknown: "未知",
  },
  "en-US": {
    workspaceSubtitle: "mistral Translation Workbench (Stage-2 Fallback)",
    navTranslate: "Translate",
    navLocalModels: "Raw Engine /ui",
    navGlossary: "Pack Upload",
    connected: "Connected",
    connecting: "Connecting",
    unauthorized: "Locked",
    loginTitle: "Connect to Local mistral",
    loginHint:
      "Copy the local access token from the Connection & API tab in the Berth native plugin page.",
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

    unknown: "Unknown",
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
