export type PageUiLang = "zh-CN" | "en";

export const DEFAULT_UI_LANG: PageUiLang = "zh-CN";

export function normalizePageLang(lang?: string | null): PageUiLang {
  return (lang || "").toLowerCase().startsWith("en") ? "en" : DEFAULT_UI_LANG;
}

export interface PageErrorAction {
  kind: "open-settings" | "open-manager";
  route?: string;
  zhLabel: string;
  enLabel: string;
}

interface PageErrorSpec {
  zh: string;
  en: string;
  action?: PageErrorAction;
}

const ACTION_CHANNELS: PageErrorAction = {
  kind: "open-manager",
  route: "channels",
  zhLabel: "去渠道设置",
  enLabel: "Open Channels",
};

const ACTION_INSTANCES: PageErrorAction = {
  kind: "open-manager",
  route: "instances",
  zhLabel: "查看本地模型",
  enLabel: "Open Instances",
};

const ACTION_PAIR: PageErrorAction = {
  kind: "open-settings",
  route: "manager",
  zhLabel: "打开管理器连接",
  enLabel: "Open Manager Settings",
};

const ACTION_MANAGER: PageErrorAction = {
  kind: "open-manager",
  zhLabel: "打开管理器排查",
  enLabel: "Open mistral",
};

const PAGE_ERRORS: Record<string, PageErrorSpec> = {
  CANCELLED: { zh: "操作已取消。", en: "Operation cancelled." },
  MANAGER_OFFLINE: {
    zh: "本地管理器 mistral 未运行。",
    en: "Local mistral manager is not running.",
    action: ACTION_PAIR,
  },
  MANAGER_UPDATING: {
    zh: "本地管理器正在更新并重启，请稍候数秒后再试。",
    en: "Local mistral manager is updating and restarting.",
  },
  MANAGER_UNPAIRED: {
    zh: "轻译尚未与本地管理器 mistral 配对。",
    en: "Qingyi is not paired with local mistral manager yet.",
    action: ACTION_PAIR,
  },
  origin_rejected: {
    zh: "当前扩展来源未被本地管理器允许，请检查管理器授权设置。",
    en: "Extension origin was rejected by local mistral manager.",
    action: ACTION_PAIR,
  },
  PAIRING_REJECTED: {
    zh: "配对请求已被拒绝，请重新发起配对。",
    en: "Pairing request was rejected. Please try pairing again.",
    action: ACTION_PAIR,
  },
  PAIRING_EXPIRED: {
    zh: "配对请求已过期，请重新发起配对。",
    en: "Pairing request expired. Please start pairing again.",
    action: ACTION_PAIR,
  },
  pairing_not_found: {
    zh: "配对请求不存在或已失效，请重新发起配对。",
    en: "Pairing request was not found or has expired.",
    action: ACTION_PAIR,
  },
  invalid_params: {
    zh: "请求参数不符合要求，请检查渠道配置。",
    en: "Invalid request parameters. Check channel settings.",
    action: ACTION_CHANNELS,
  },
  KEY_REQUIRED: {
    zh: "尚未配置云端 API Key，请前往 mistral 渠道设置。",
    en: "Cloud API key is not configured in mistral channels.",
    action: ACTION_CHANNELS,
  },
  cloud_key_required: {
    zh: "尚未填写云端 API Key，请前往 mistral 渠道设置。",
    en: "Cloud API key is missing. Configure it in mistral channels.",
    action: ACTION_CHANNELS,
  },
  cloud_auth_rejected: {
    zh: "云端 API Key 鉴权被拒绝（401/403），请核对密钥与权限。",
    en: "Cloud API key was rejected (401/403). Check your key and permissions.",
    action: ACTION_CHANNELS,
  },
  DEEPL_KEY_REQUIRED: {
    zh: "尚未配置 DeepL API Key，请前往 mistral 渠道设置。",
    en: "DeepL API key is not configured in mistral channels.",
    action: ACTION_CHANNELS,
  },
  deepl_key_required: {
    zh: "尚未填写 DeepL API Key，请前往 mistral 渠道设置。",
    en: "DeepL API key is missing. Configure it in mistral channels.",
    action: ACTION_CHANNELS,
  },
  deepl_auth_rejected: {
    zh: "DeepL API Key 鉴权被拒绝（401/403），请核对密钥。",
    en: "DeepL API key was rejected (401/403). Check your key.",
    action: ACTION_CHANNELS,
  },
  deepl_unsupported_lang: {
    zh: "DeepL 不支持当前源语言或目标语言，请切换语言或渠道。",
    en: "DeepL does not support this language pair.",
    action: ACTION_CHANNELS,
  },
  channel_not_found: {
    zh: "指定渠道不存在或已被删除，请在 mistral 渠道页重新配置。",
    en: "Channel not found or deleted. Reconfigure it in mistral channels.",
    action: ACTION_CHANNELS,
  },
  local_route_disabled: {
    zh: "当前要求仅用本地模型，但本地模型未安装或已停用。",
    en: "Local-only routing was requested, but local model is missing or disabled.",
    action: ACTION_CHANNELS,
  },
  route_unavailable: {
    zh: "当前翻译路由暂不可用，请稍后重试或在 mistral 渠道页排查。",
    en: "Translation route is temporarily unavailable.",
    action: ACTION_CHANNELS,
  },
  no_available_route: {
    zh: "当前没有可用的翻译路由，请检查本地模型与云端渠道。",
    en: "No translation route is currently available.",
    action: ACTION_CHANNELS,
  },
  translation_failed: {
    zh: "翻译未成功，请稍后重试或打开管理器排查。",
    en: "Translation failed. Retry or inspect mistral.",
    action: ACTION_MANAGER,
  },
  TRANSLATION_FAILED: {
    zh: "翻译未成功，请稍后重试或打开管理器排查。",
    en: "Translation failed. Retry or inspect mistral.",
    action: ACTION_MANAGER,
  },
  deployment_unknown: {
    zh: "找不到指定的本地模型部署，请在 mistral 查看部署状态。",
    en: "Local model deployment was not found in mistral.",
    action: ACTION_INSTANCES,
  },
  engine_exited: {
    zh: "本地推理引擎异常退出，请在 mistral 查看日志或改用 CPU。",
    en: "Local inference engine exited unexpectedly.",
    action: ACTION_INSTANCES,
  },
  engine_inference_failed: {
    zh: "本地推理失败，请在 mistral 查看部署日志。",
    en: "Local inference failed. Inspect deployment logs in mistral.",
    action: ACTION_INSTANCES,
  },
  LOCAL_MODEL_NOT_INSTALLED: {
    zh: "本地管理器尚未安装模型或推理引擎，请前往 mistral 下载部署。",
    en: "Model or runtime is not installed in mistral yet.",
    action: ACTION_INSTANCES,
  },
  model_not_installed: {
    zh: "本地模型尚未安装，请前往 mistral 下载。",
    en: "Local model is not installed in mistral yet.",
    action: ACTION_INSTANCES,
  },
  install_engine_and_model_first: {
    zh: "尚未安装本地推理引擎或模型权重，请前往 mistral 部署。",
    en: "Install the local runtime and model weights in mistral first.",
    action: ACTION_INSTANCES,
  },
  LOCAL_RUNTIME_STOPPED: {
    zh: "本地模型当前未启动且已关闭按需启动，请在 mistral 中启动。",
    en: "Local model is stopped and auto-start is disabled in mistral.",
    action: ACTION_INSTANCES,
  },
  runtime_stopped: {
    zh: "本地模型当前未启动且已关闭按需启动，请在 mistral 中启动。",
    en: "Local model is stopped and auto-start is disabled in mistral.",
    action: ACTION_INSTANCES,
  },
  LOCAL_RUNTIME_LOADING: {
    zh: "本地模型正在加载权重，请稍候…",
    en: "Local model is loading weights; please wait…",
  },
  LOCAL_STARTUP_TIMEOUT: {
    zh: "等待本地模型冷启动超时。",
    en: "Timed out waiting for local model startup.",
    action: ACTION_INSTANCES,
  },
  LOCAL_RUNTIME_COOLDOWN: {
    zh: "本地模型连续启动失败处于冷却期，请在 mistral 查看原因或改用 CPU。",
    en: "Local model is in crash cooldown. Check mistral or switch to CPU.",
    action: ACTION_INSTANCES,
  },
  runtime_cooldown: {
    zh: "本地模型连续启动失败处于冷却期，请在 mistral 查看原因或改用 CPU。",
    en: "Local model is in crash cooldown. Check mistral or switch to CPU.",
    action: ACTION_INSTANCES,
  },
  translation_input_empty: {
    zh: "翻译内容为空，未发送请求。",
    en: "Translation input is empty.",
  },
  translation_too_many_segments: {
    zh: "单次请求段落数超出上限（最多 256 段），请分批提交。",
    en: "Too many segments in a single request (max 256).",
  },
  translation_segment_too_long: {
    zh: "单段文本超出长度上限（最多 8000 个字符），请拆分后重试。",
    en: "A single segment exceeds the character limit (max 8000).",
  },
  translation_total_too_long: {
    zh: "单次请求总字数超出上限（最多 64000 个字符），请分批提交。",
    en: "Total request length exceeds the limit (max 64000 chars).",
  },
  invalid_stream_id: {
    zh: "流式请求标识无效或已失效，请重新发起翻译。",
    en: "Invalid stream identifier. Please retry.",
  },
  TIMEOUT: {
    zh: "翻译请求响应超时。",
    en: "Translation request timed out.",
    action: ACTION_MANAGER,
  },
  NETWORK_OR_RESPONSE_ERROR: {
    zh: "网络连接异常或服务未响应。",
    en: "Network error or no response from translation service.",
    action: ACTION_MANAGER,
  },
  STREAM_INTERRUPTED: {
    zh: "流式连接提前结束，该段未收到译文。",
    en: "Stream ended before this segment was returned.",
    action: ACTION_MANAGER,
  },
  INVALID_TRANSLATION: {
    zh: "译文占位符校验未通过，已保留原文。",
    en: "Translation altered placeholders; original text preserved.",
  },
  invalid_translation: {
    zh: "译文为空或破坏了内部占位符，请检查后再保存。",
    en: "Translation is empty or altered placeholders.",
  },
  EMPTY_RESPONSE: {
    zh: "翻译服务返回空内容。",
    en: "Provider returned empty response.",
    action: ACTION_MANAGER,
  },
  INVALID_PROVIDER_RESPONSE: {
    zh: "翻译服务返回格式异常。",
    en: "Unexpected provider response format.",
    action: ACTION_MANAGER,
  },
  EXTENSION_DISCONNECTED: {
    zh: "扩展后台已断开或正在重连；若未继续请刷新页面。",
    en: "Extension worker disconnected; refresh page if needed.",
  },
  EXTENSION_UNAVAILABLE: {
    zh: "扩展后台暂未响应，请稍后重试。",
    en: "Extension worker unavailable; please retry.",
  },
  WEB_PAGE_REQUIRED: {
    zh: "当前页面不允许注入翻译脚本。",
    en: "Extensions cannot run on this browser page.",
  },
  FILE_ACCESS_REQUIRED: {
    zh: "请在扩展管理页开启“允许访问文件网址”。",
    en: "Enable 'Allow access to file URLs' in extension settings.",
  },
  SITE_PERMISSION_REQUIRED: {
    zh: "未授予此网站自动运行权限。",
    en: "Site host permission was declined.",
  },
  INVALID_SELECTOR: {
    zh: "跳过 CSS 选择器语法无效，请检查后重试。",
    en: "Invalid CSS selector syntax.",
  },
  INVALID_SITE_URL: {
    zh: "站点地址仅支持 http:// 或 https:// 网址。",
    en: "Site URL must use http:// or https://.",
  },
};

export interface ResolvedPageError {
  code: string;
  message: string;
  isCancelled: boolean;
  action?: {
    kind: "open-settings" | "open-manager";
    route?: string;
    label: string;
  };
}

export function resolvePageError(
  err: unknown,
  langInput?: string | null,
): ResolvedPageError {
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
    return {
      code,
      message: en ? hit.en : hit.zh,
      isCancelled: false,
      ...(hit.action
        ? {
            action: {
              kind: hit.action.kind,
              route: hit.action.route,
              label: en ? hit.action.enLabel : hit.action.zhLabel,
            },
          }
        : {}),
    };
  }
  const m = /^(LOCAL_HTTP_|HTTP_|DEEPL_HTTP_|http_)(\d{3})$/.exec(code);
  if (m) {
    const prefix = m[1];
    const status = Number(m[2]);
    if (prefix === "LOCAL_HTTP_" && (status === 401 || status === 403)) {
      return {
        code: "MANAGER_UNPAIRED",
        message: en
          ? "Authentication rejected (HTTP " +
            status +
            "). Pair with mistral again."
          : `鉴权未通过（HTTP ${status}），请重新与 mistral 管理器配对。`,
        isCancelled: false,
        action: {
          kind: ACTION_PAIR.kind,
          route: ACTION_PAIR.route,
          label: en ? ACTION_PAIR.enLabel : ACTION_PAIR.zhLabel,
        },
      };
    }
    if (status === 401 || status === 403) {
      return {
        code,
        message: en
          ? `Upstream rejected authentication or access (HTTP ${status}).`
          : `上游服务拒绝鉴权或访问（HTTP ${status}），请检查渠道密钥。`,
        isCancelled: false,
        action: {
          kind: ACTION_CHANNELS.kind,
          route: ACTION_CHANNELS.route,
          label: en ? ACTION_CHANNELS.enLabel : ACTION_CHANNELS.zhLabel,
        },
      };
    }
    if (status === 429) {
      return {
        code,
        message: en
          ? "Rate limit reached (HTTP 429). Please retry shortly."
          : "触发请求频率或配额限制（HTTP 429），请稍后重试。",
        isCancelled: false,
        action: {
          kind: ACTION_CHANNELS.kind,
          route: ACTION_CHANNELS.route,
          label: en ? ACTION_CHANNELS.enLabel : ACTION_CHANNELS.zhLabel,
        },
      };
    }
    return {
      code,
      message: en
        ? `Service error (HTTP ${status}).`
        : `翻译服务异常（HTTP ${status}）。`,
      isCancelled: false,
      action: {
        kind: ACTION_MANAGER.kind,
        route: ACTION_MANAGER.route,
        label: en ? ACTION_MANAGER.enLabel : ACTION_MANAGER.zhLabel,
      },
    };
  }
  return {
    code,
    message: en ? "Translation did not complete." : "翻译未能完成。",
    isCancelled: false,
  };
}
