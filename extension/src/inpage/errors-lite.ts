import { CHANNEL_PAGE_ERRORS } from "./errors/channel-errors";
import { CORE_PAGE_ERRORS } from "./errors/core-errors";
import { ENGINE_PAGE_ERRORS } from "./errors/engine-errors";
import { MANAGER_PAGE_ERRORS } from "./errors/manager-errors";
import { SYSTEM_PAGE_ERRORS } from "./errors/system-errors";
import {
  ACTION_CHANNELS,
  ACTION_MANAGER,
  ACTION_PAIR,
  ACTION_RELOAD,
  DEFAULT_UI_LANG,
  isContextInvalidatedMessage,
  normalizePageLang,
  type PageErrorAction,
  type PageErrorSpec,
  type PageUiLang,
} from "./errors/types";

export {
  DEFAULT_UI_LANG,
  isContextInvalidatedMessage,
  normalizePageLang,
  type PageErrorAction,
  type PageUiLang,
};

const PAGE_ERRORS: Record<string, PageErrorSpec> = {
  ...CORE_PAGE_ERRORS,
  ...CHANNEL_PAGE_ERRORS,
  ...MANAGER_PAGE_ERRORS,
  ...ENGINE_PAGE_ERRORS,
  ...SYSTEM_PAGE_ERRORS,
};

const CANCEL_CODES = new Set([
  "CANCELLED",
  "cancelled",
  "user_cancelled",
  "dialog_cancelled",
  "IMPORT_CANCELLED",
  "AbortError",
]);

export interface ResolvedPageError {
  code: string;
  message: string;
  isCancelled: boolean;
  action?: {
    kind: "open-settings" | "open-manager" | "reload-page";
    route?: string;
    label: string;
  };
}

function actionOf(spec: PageErrorAction, en: boolean) {
  return {
    kind: spec.kind,
    route: spec.route,
    label: en ? spec.enLabel : spec.zhLabel,
  };
}

function resolveHttpError(
  code: string,
  prefix: string,
  status: number,
  en: boolean,
): ResolvedPageError {
  if (prefix === "local_http_") {
    return {
      code,
      message: en
        ? `Local mistral encountered an error (HTTP ${status}). Restart mistral and try again.`
        : `本地 mistral 出错了（HTTP ${status}），请重启 mistral 后重试。`,
      isCancelled: false,
      action: actionOf(ACTION_MANAGER, en),
    };
  }
  const targetZh =
    prefix === "LOCAL_HTTP_"
      ? "本地管理器"
      : prefix === "PACK_HTTP_"
        ? "词库服务器"
        : prefix === "RELEASE_HTTP_"
          ? "更新源"
          : prefix === "DEEPL_HTTP_"
            ? "DeepL 服务"
            : "翻译服务";
  const targetEn =
    prefix === "LOCAL_HTTP_"
      ? "Local manager"
      : prefix === "PACK_HTTP_"
        ? "Dictionary server"
        : prefix === "RELEASE_HTTP_"
          ? "Update server"
          : prefix === "DEEPL_HTTP_"
            ? "DeepL API"
            : "Translation provider";

  if (prefix === "LOCAL_HTTP_" && (status === 401 || status === 403)) {
    return {
      code: "MANAGER_UNPAIRED",
      message: en
        ? `Authentication rejected (HTTP ${status}). Pair with mistral again.`
        : `鉴权未通过（HTTP ${status}），请重新与 mistral 管理器配对。`,
      isCancelled: false,
      action: actionOf(ACTION_PAIR, en),
    };
  }
  if (status === 401 || status === 403) {
    return {
      code,
      message: en
        ? `${targetEn} rejected authentication or access (HTTP ${status}). Check your key and permissions.`
        : `${targetZh}拒绝鉴权或访问（HTTP ${status}），请检查渠道密钥或权限。`,
      isCancelled: false,
      action: actionOf(ACTION_CHANNELS, en),
    };
  }
  if (status === 404) {
    return {
      code,
      message: en
        ? `${targetEn} returned 404 Not Found. Check the configured URL or model name.`
        : `${targetZh}返回 404 未找到，请检查地址、模型或仓库名称。`,
      isCancelled: false,
      action: actionOf(ACTION_CHANNELS, en),
    };
  }
  if (status === 413) {
    return {
      code,
      message: en
        ? `${targetEn} rejected the request as too large (HTTP 413).`
        : `${targetZh}提示单次请求内容过大（HTTP 413）。`,
      isCancelled: false,
      action: actionOf(ACTION_MANAGER, en),
    };
  }
  if (status === 400 || status === 422) {
    return {
      code,
      message: en
        ? `${targetEn} rejected the request parameters (HTTP ${status}). Check model and endpoint settings.`
        : `${targetZh}拒绝了请求参数（HTTP ${status}），请核对模型名称与接口兼容性。`,
      isCancelled: false,
      action: actionOf(ACTION_CHANNELS, en),
    };
  }
  if (status === 429) {
    return {
      code,
      message: en
        ? `${targetEn} reached its rate limit (HTTP 429). Please retry shortly.`
        : `${targetZh}触发请求频率或配额限制（HTTP 429），请稍后重试。`,
      isCancelled: false,
      action: actionOf(ACTION_CHANNELS, en),
    };
  }
  if (status >= 500) {
    return {
      code,
      message: en
        ? `${targetEn} encountered a server error (HTTP ${status}). Please retry shortly.`
        : `${targetZh}暂时不可用或内部异常（HTTP ${status}），请稍后重试。`,
      isCancelled: false,
      action: actionOf(ACTION_MANAGER, en),
    };
  }
  return {
    code,
    message: en
      ? `${targetEn} returned unexpected HTTP status ${status}.`
      : `${targetZh}返回异常状态（HTTP ${status}）。`,
    isCancelled: false,
    action: actionOf(ACTION_MANAGER, en),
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
  if (CANCEL_CODES.has(code)) {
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
      ...(hit.action ? { action: actionOf(hit.action, en) } : {}),
    };
  }
  if (isContextInvalidatedMessage(code)) {
    const spec = PAGE_ERRORS.EXTENSION_RELOADED;
    return {
      code: "EXTENSION_RELOADED",
      message: en ? spec.en : spec.zh,
      isCancelled: false,
      action: {
        kind: ACTION_RELOAD.kind,
        label: en ? ACTION_RELOAD.enLabel : ACTION_RELOAD.zhLabel,
      },
    };
  }
  const m =
    /^(local_http_|LOCAL_HTTP_|HTTP_|DEEPL_HTTP_|http_|PACK_HTTP_|RELEASE_HTTP_)(\d{3})$/.exec(
      code,
    );
  if (m) {
    return resolveHttpError(code, m[1], Number(m[2]), en);
  }
  return {
    code,
    message: en ? "Translation did not complete." : "翻译未能完成。",
    isCancelled: false,
  };
}

// Short single-line title for the in-page progress capsule header; full explanation goes in .hint-line.
export function shortErrorTitle(
  err: unknown,
  locale?: string | null,
): string {
  const lang = normalizePageLang(locale);
  const en = lang === "en";
  const resolved = resolvePageError(err, lang);
  if (resolved.isCancelled) return en ? "Cancelled" : "已取消";
  const code = resolved.code;
  if (/^(cloud_key_required|KEY_REQUIRED|deepl_key_required|DEEPL_KEY_REQUIRED)$/i.test(code)) {
    return en ? "API key required" : "需要配置 Key";
  }
  if (/^(cloud_auth_rejected|deepl_auth_rejected|cloud_upstream_forbidden|forbidden|invalid_token)$/i.test(code)) {
    return en ? "Access rejected" : "鉴权或权限失败";
  }
  if (/^(cloud_quota_exhausted|deepl_quota_exceeded)$/i.test(code)) {
    return en ? "Quota exhausted" : "额度已用尽";
  }
  if (/^(cloud_rate_limited|rate_limited)$/i.test(code)) {
    return en ? "Rate limited" : "服务限流";
  }
  if (/^EXTENSION_RELOADED$/i.test(code)) {
    return en ? "Extension updated" : "扩展已更新";
  }
  if (/^TIMEOUT$/i.test(code)) {
    return en ? "Timed out" : "请求超时";
  }
  if (/^(MANAGER_OFFLINE|MANAGER_WAKE_FAILED|manager_stopped|manager_connection_failed)$/i.test(code)) {
    return en ? "mistral not running" : "mistral 未运行";
  }
  if (/^(MANAGER_UPDATING|manager_updating)$/i.test(code)) {
    return en ? "Updating mistral" : "正在更新重启";
  }
  if (/^MANAGER_UNPAIRED$/i.test(code)) {
    return en ? "Not paired yet" : "尚未配对";
  }
  if (/^manager_window_unavailable$/i.test(code)) {
    return en ? "Cannot open mistral" : "无法打开 mistral";
  }
  if (/^(cloud_connection_failed|engine_connection_failed|NETWORK_OR_RESPONSE_ERROR)$/i.test(code)) {
    return en ? "Connection failed" : "连接失败";
  }
  if (/^(LOCAL_RUNTIME_STOPPED|LOCAL_MODEL_NOT_INSTALLED|engine_missing|translation_model_not_ready)$/i.test(code)) {
    return en ? "Local model not ready" : "本地模型未就绪";
  }
  if (/^(LOCAL_RUNTIME_COOLDOWN|ENGINE_OUT_OF_MEMORY|ENGINE_DRIVER_TOO_OLD|ENGINE_MODEL_CORRUPT|ENGINE_PORT_CONFLICT)$/i.test(code)) {
    return en ? "Model cooling down" : "模型冷却中";
  }
  if (/^(LOCAL_RUNTIME_LOADING)$/i.test(code)) {
    return en ? "Model starting" : "模型启动中";
  }
  if (/^cloud_param_unsupported$|^cloud_bad_request$/i.test(code)) {
    return en ? "Parameter error" : "参数不兼容";
  }
  return en ? "Translation paused" : "翻译已暂停";
}
