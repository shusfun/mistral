export type PageUiLang = "zh-CN" | "en";

export function normalizePageLang(lang?: string | null): PageUiLang {
  return (lang || "").toLowerCase().startsWith("en") ? "en" : "zh-CN";
}

const PAGE_ERRORS: Record<string, [zh: string, en: string]> = {
  CANCELLED: ["操作已取消。", "Operation cancelled."],
  MANAGER_OFFLINE: [
    "无法连接本地服务 mistral，请确认 Berth 正在运行。",
    "Cannot reach local mistral service. Confirm Berth is running.",
  ],
  MANAGER_UPDATING: [
    "本地管理器正在更新并重启，请稍候数秒后再试。",
    "Local mistral manager is updating and restarting.",
  ],
  MANAGER_UNPAIRED: [
    "轻译尚未与本地管理器 mistral 配对。",
    "Qingyi is not paired with local mistral manager yet.",
  ],
  PLUGIN_MANAGED_UI: [
    "请在 Berth 的 mistral 插件页打开管理页。",
    "Open the management console from the mistral plugin page in Berth.",
  ],
  KEY_REQUIRED: [
    "尚未配置云端 API Key，请前往 mistral 管理器设置。",
    "Cloud API key is not configured in mistral manager.",
  ],
  DEEPL_KEY_REQUIRED: [
    "尚未配置 DeepL API Key，请前往 mistral 管理器设置。",
    "DeepL API key is not configured in mistral manager.",
  ],
  LOCAL_MODEL_NOT_INSTALLED: [
    "本地管理器尚未安装模型或推理引擎，请前往 mistral 下载部署。",
    "Model or runtime is not installed in mistral yet.",
  ],
  LOCAL_RUNTIME_STOPPED: [
    "本地模型当前未启动且已关闭按需启动，请在 mistral 中启动。",
    "Local model is stopped and auto-start is disabled in mistral.",
  ],
  LOCAL_RUNTIME_LOADING: [
    "本地模型正在加载权重，请稍候…",
    "Local model is loading weights; please wait…",
  ],
  LOCAL_STARTUP_TIMEOUT: [
    "等待本地模型冷启动超时。",
    "Timed out waiting for local model startup.",
  ],
  LOCAL_RUNTIME_COOLDOWN: [
    "本地模型连续启动失败处于冷却期，请在 mistral 查看原因或改用 CPU。",
    "Local model is in crash cooldown. Check mistral or switch to CPU.",
  ],
  ENGINE_OUT_OF_MEMORY: [
    "引擎启动失败：显存不足。请关闭占用显存的程序、降低量化档位或改用 CPU。",
    "Engine failed: out of GPU memory. Close GPU apps, lower quantization, or use CPU.",
  ],
  ENGINE_DRIVER_TOO_OLD: [
    "引擎启动失败：显卡驱动版本过低。请更新显卡驱动或临时改用 CPU。",
    "Engine failed: GPU driver is too old. Update driver or switch to CPU.",
  ],
  ENGINE_MODEL_CORRUPT: [
    "引擎启动失败：模型文件可能已损坏。请删除当前模型后重新下载。",
    "Engine failed: model file appears corrupted. Delete and re-download the model.",
  ],
  ENGINE_PORT_CONFLICT: [
    "引擎启动失败：本地端口冲突。请关闭占用端口的程序后重试。",
    "Engine failed: local port already in use. Close the conflicting process and retry.",
  ],
  DAILY_QUOTA_REACHED: [
    "今日云端用量已达上限，云端请求已暂停（本地模型不受影响）。",
    "Daily cloud quota reached; cloud requests paused.",
  ],
  TIMEOUT: ["翻译请求响应超时。", "Translation request timed out."],
  NETWORK_OR_RESPONSE_ERROR: [
    "网络连接异常或服务未响应。",
    "Network error or no response from translation service.",
  ],
  INVALID_TRANSLATION: [
    "译文占位符校验未通过，已保留原文。",
    "Translation altered placeholders; original text preserved.",
  ],
  EMPTY_RESPONSE: ["翻译服务返回空内容。", "Provider returned empty response."],
  INVALID_PROVIDER_RESPONSE: [
    "翻译服务返回格式异常。",
    "Unexpected provider response format.",
  ],
  EXTENSION_DISCONNECTED: [
    "扩展后台正在重连；若未继续请刷新页面。",
    "Extension worker reconnecting; refresh page if needed.",
  ],
  EXTENSION_UNAVAILABLE: [
    "扩展后台暂未响应，请稍后重试。",
    "Extension worker unavailable; please retry.",
  ],
  WEB_PAGE_REQUIRED: [
    "当前页面不允许注入翻译脚本。",
    "Extensions cannot run on this browser page.",
  ],
  FILE_ACCESS_REQUIRED: [
    "请在扩展管理页开启“允许访问文件网址”。",
    "Enable 'Allow access to file URLs' in extension settings.",
  ],
  SITE_PERMISSION_REQUIRED: [
    "未授予此网站自动运行权限。",
    "Site host permission was declined.",
  ],
};

export function resolvePageError(
  err: unknown,
  langInput?: string | null,
): { code: string; message: string; isCancelled: boolean } {
  const lang = normalizePageLang(langInput);
  const en = lang === "en";
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "FAILED";
  const code = raw.trim();
  if (code === "CANCELLED" || /abort|cancel/i.test(code)) {
    return {
      code: "CANCELLED",
      message: en ? "Operation cancelled." : "操作已取消。",
      isCancelled: true,
    };
  }
  const hit = PAGE_ERRORS[code];
  if (hit) {
    return { code, message: en ? hit[1] : hit[0], isCancelled: false };
  }
  const m = /^(LOCAL_HTTP_|HTTP_|DEEPL_HTTP_)(\d{3})$/.exec(code);
  if (m) {
    const status = Number(m[2]);
    if (status === 401 || status === 403) {
      return {
        code: "MANAGER_UNPAIRED",
        message: en
          ? "Authentication rejected (HTTP " + status + "). Pair with mistral again."
          : `鉴权未通过（HTTP ${status}），请重新与 mistral 管理器配对。`,
        isCancelled: false,
      };
    }
    if (status === 429) {
      return {
        code,
        message: en
          ? "Rate limit reached (HTTP 429). Please retry shortly."
          : "触发请求频率或配额限制（HTTP 429），请稍后重试。",
        isCancelled: false,
      };
    }
    return {
      code,
      message: en
        ? `Service error (HTTP ${status}).`
        : `翻译服务异常（HTTP ${status}）。`,
      isCancelled: false,
    };
  }
  return {
    code,
    message: en ? "Translation did not complete." : "翻译未能完成。",
    isCancelled: false,
  };
}
