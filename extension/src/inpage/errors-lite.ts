export type PageUiLang = "zh-CN" | "en";

export const DEFAULT_UI_LANG: PageUiLang = "zh-CN";

export function normalizePageLang(lang?: string | null): PageUiLang {
  return (lang || "").toLowerCase().startsWith("en") ? "en" : DEFAULT_UI_LANG;
}

export interface PageErrorAction {
  kind: "open-settings" | "open-manager" | "reload-page";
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

const ACTION_RELOAD: PageErrorAction = {
  kind: "reload-page",
  zhLabel: "刷新页面",
  enLabel: "Refresh page",
};

export function isContextInvalidatedMessage(msg: string): boolean {
  return /Extension context invalidated|Receiving end does not exist|message port closed/i.test(
    msg,
  );
}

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
  tokenizer_local_fallback: {
    zh: "未找到本地分词器且补下载失败，本次已退回在线获取分词器。",
    en: "Local tokenizer is missing and could not be downloaded; fell back to online tokenizer resolution.",
    action: ACTION_INSTANCES,
  },
  tokenizer_metadata_missing: {
    zh: "未能获取分词器文件的校验信息。",
    en: "Could not retrieve tokenizer file metadata.",
    action: ACTION_INSTANCES,
  },
  tokenizer_invalid: {
    zh: "下载的分词器文件无效或为空。",
    en: "The downloaded tokenizer file is invalid or empty.",
    action: ACTION_INSTANCES,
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
  EXTENSION_RELOADED: {
    zh: "扩展已更新，请刷新当前页面以恢复翻译",
    en: "Extension updated. Refresh this page to continue translating.",
    action: ACTION_RELOAD,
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

  // E1 新错误码
  cloud_upstream_forbidden: {
    zh: "该渠道拒绝访问这个模型，请换一个模型，或联系服务商开通。",
    en: "This channel denied access to the model. Switch models or contact your provider.",
    action: ACTION_CHANNELS,
  },
  cloud_quota_exhausted: {
    zh: "余额或额度已用尽，请充值或更换其他渠道。",
    en: "Quota or balance exhausted. Top up your account or switch channels.",
    action: ACTION_CHANNELS,
  },
  deepl_quota_exceeded: {
    zh: "DeepL 字符额度已用尽，请升级套餐或换用其他渠道。",
    en: "DeepL character quota exceeded. Upgrade your plan or switch channels.",
    action: ACTION_CHANNELS,
  },
  cloud_param_unsupported: {
    zh: "该模型不支持当前请求参数，自动适配后仍失败，请检查模型或协议设置。",
    en: "This model rejected an unsupported parameter even after auto-adaptation. Check the model or protocol settings.",
    action: ACTION_CHANNELS,
  },
  cloud_bad_request: {
    zh: "渠道拒绝了请求参数，请核对模型名称与接口兼容性。",
    en: "The channel rejected the request parameters. Check the model name and endpoint compatibility.",
    action: ACTION_CHANNELS,
  },

  // 渠道、路由与上游补齐
  cloud_rate_limited: {
    zh: "服务限流了，稍后会自动重试。",
    en: "The service is rate limiting requests. It will be retried shortly.",
    action: ACTION_CHANNELS,
  },
  cloud_connection_failed: {
    zh: "连不上服务，请检查地址和网络。",
    en: "Could not reach the service. Check the address and your network.",
    action: ACTION_CHANNELS,
  },
  cloud_timeout: {
    zh: "云端服务响应超时，请稍后重试或检查网络。",
    en: "The cloud service timed out. Please retry or check your network.",
    action: ACTION_CHANNELS,
  },
  cloud_response_truncated: {
    zh: "云端返回内容超过大小限制被截断，请稍后重试或减小单次请求量。",
    en: "The cloud response exceeded the size limit and was truncated. Please retry with a smaller request.",
    action: ACTION_CHANNELS,
  },
  cloud_not_configured: {
    zh: "尚未配置云端翻译渠道，请在 mistral 渠道页添加。",
    en: "No cloud translation channel is configured. Add one in mistral Channels.",
    action: ACTION_CHANNELS,
  },
  cloud_image_confirmation_required: {
    zh: "将图片发送到云端渠道前需要确认隐私提示。",
    en: "Confirm the privacy notice before sending images to a cloud channel.",
    action: ACTION_MANAGER,
  },
  invalid_endpoint: {
    zh: "服务地址格式不正确，请检查网址后重试。",
    en: "Invalid service endpoint URL. Check the address and try again.",
    action: ACTION_CHANNELS,
  },
  invalid_api_key: {
    zh: "API Key 格式不对，请重新粘贴。",
    en: "The API key looks malformed. Paste it again.",
    action: ACTION_CHANNELS,
  },
  invalid_protocol: {
    zh: "不支持这个协议。",
    en: "This protocol is not supported.",
    action: ACTION_CHANNELS,
  },
  unsupported_protocol: {
    zh: "服务不认识这些协议，请手动选择协议或检查地址。",
    en: "The service did not accept any supported protocol. Pick one manually or check the address.",
    action: ACTION_CHANNELS,
  },
  model_required: {
    zh: "请选择或输入模型名称。",
    en: "Choose or enter a model name.",
    action: ACTION_CHANNELS,
  },
  models_fetch_failed: {
    zh: "拉不到模型列表，可以直接输入模型 ID。",
    en: "Could not fetch the model list. You can type a model ID instead.",
    action: ACTION_CHANNELS,
  },
  models_not_supported: {
    zh: "这个服务不提供模型列表，请直接输入模型 ID。",
    en: "This service does not list its models. Type a model ID instead.",
    action: ACTION_CHANNELS,
  },
  channel_stale: {
    zh: "渠道配置已被更新，请刷新后重试。",
    en: "Channel configuration changed. Refresh and try again.",
    action: ACTION_CHANNELS,
  },
  empty_response: {
    zh: "翻译服务返回了空内容。",
    en: "Provider returned an empty response.",
    action: ACTION_MANAGER,
  },
  cloud_non_translation: {
    zh: "云端模型返回了非译文内容（如拒答或复述指令），已重试一次仍无效。",
    en: "Cloud model returned a non-translation reply even after retrying.",
    action: ACTION_CHANNELS,
  },
  invalid_response: {
    zh: "翻译服务返回的数据格式异常。",
    en: "Provider returned an unexpected response format.",
    action: ACTION_MANAGER,
  },
  invalid_routing: {
    zh: "路由配置无效，请在 mistral 渠道页检查。",
    en: "Invalid routing configuration. Check mistral Channels.",
    action: ACTION_CHANNELS,
  },
  invalid_route: {
    zh: "指定的路由配置无效，请刷新后重试。",
    en: "Invalid route configuration. Refresh and try again.",
    action: ACTION_CHANNELS,
  },
  empty_source: {
    zh: "源文本为空，请填写内容后再试。",
    en: "Source text is empty. Enter text and try again.",
  },
  duplicate_segment_index: {
    zh: "请求里包含重复的段落编号，请重试。",
    en: "The request contains duplicate segment indices. Please retry.",
  },
  invalid_segment_index: {
    zh: "段落编号无效，请重试。",
    en: "Invalid segment index. Please retry.",
  },
  stream_id_conflict: {
    zh: "流式请求标识冲突，请重新发起翻译。",
    en: "Stream identifier conflict. Please start a new translation.",
  },
  translation_model_not_ready: {
    zh: "翻译模型尚未就绪，请等待加载完成或检查部署状态。",
    en: "Translation model is not ready yet. Wait for loading or check deployments.",
    action: ACTION_INSTANCES,
  },
  single_text_model: {
    zh: "当前为单文本模型，请使用对应的推理接口。",
    en: "This model accepts single text input only.",
    action: ACTION_INSTANCES,
  },

  // 本地管理器与连接鉴权补齐
  manager_updating: {
    zh: "本地管理器正在更新并重启，请稍候数秒后再试。",
    en: "Local mistral manager is updating and restarting. Retry shortly.",
  },
  manager_stopped: {
    zh: "本地管理器已停止运行，请重新启动 mistral。",
    en: "Local mistral manager has stopped. Relaunch mistral.",
    action: ACTION_PAIR,
  },
  manager_connection_failed: {
    zh: "连不上本地管理器 mistral，请确认它正在运行。",
    en: "Could not reach local mistral manager. Make sure it is running.",
    action: ACTION_PAIR,
  },
  manager_identity_mismatch: {
    zh: "目标端口响应的不是预期的 mistral 实例，请检查端口配置。",
    en: "The target port did not respond as the expected mistral instance.",
    action: ACTION_PAIR,
  },
  loopback_required: {
    zh: "本地管理器仅接受本机回环地址连接。",
    en: "Local manager accepts loopback connections only.",
    action: ACTION_PAIR,
  },
  host_rejected: {
    zh: "请求 Host 被本地管理器拒绝，请检查访问地址。",
    en: "Request Host was rejected by local mistral manager.",
    action: ACTION_PAIR,
  },
  forbidden: {
    zh: "当前请求没有执行此操作的权限。",
    en: "This request is not permitted to perform the action.",
    action: ACTION_PAIR,
  },
  invalid_token: {
    zh: "本地管理器拒绝了访问凭证，请重新配对。",
    en: "Local manager rejected the access token. Pair again.",
    action: ACTION_PAIR,
  },
  invalid_exchange_code: {
    zh: "一次性登录票据无效或已过期，请从托盘重新打开。",
    en: "One-time sign-in code is invalid or expired. Reopen from the system tray.",
    action: ACTION_MANAGER,
  },
  invalid_client_id: {
    zh: "客户端标识无效，请重新发起配对。",
    en: "Invalid client ID. Start pairing again.",
    action: ACTION_PAIR,
  },
  invalid_client_type: {
    zh: "不认识的客户端类型。",
    en: "Unknown client type.",
    action: ACTION_PAIR,
  },
  pairing_not_pending: {
    zh: "该配对请求已处理或已过期，请刷新后重试。",
    en: "This pairing request is no longer pending. Refresh and try again.",
    action: ACTION_PAIR,
  },
  too_many_pending_pairings: {
    zh: "待审批配对请求过多，请先在 mistral 处理现有请求。",
    en: "Too many pending pairing requests. Handle existing ones in mistral first.",
    action: ACTION_MANAGER,
  },
  manager_window_unavailable: {
    zh: "打不开 mistral 管理台窗口，请从系统托盘打开 mistral。",
    en: "Could not open the mistral window. Open mistral from the system tray.",
  },
  active_requests_running: {
    zh: "还有翻译正在进行，请稍后再试。",
    en: "Translations are still running. Try again shortly.",
  },
  update_not_ready: { zh: "mistral 的更新还没准备好。", en: "The mistral update is not ready yet.", action: ACTION_MANAGER },
  updater_unavailable: { zh: "更新组件暂时不可用，请重启 mistral 后重试。", en: "The updater is temporarily unavailable. Restart mistral and try again.", action: ACTION_MANAGER },
  update_download_failed: { zh: "mistral 更新包下载失败。", en: "mistral could not download its update.", action: ACTION_MANAGER },
  update_restart_failed: { zh: "mistral 无法重启以完成更新。", en: "mistral could not restart to finish its update.", action: ACTION_MANAGER },
  pending_restart: { zh: "mistral 更新已就绪，重启后完成。", en: "mistral update is ready; restart to finish.", action: ACTION_MANAGER },
  already_current: { zh: "当前安装的已是最新版本。", en: "You are already running the latest version." },
  invalid_source: { zh: "请求来源无效。", en: "Invalid request source." },
  import_failed: { zh: "mistral 导入本地模型失败。", en: "mistral could not import the local model.", action: ACTION_MANAGER },
  state_corrupt: { zh: "mistral 配置文件损坏，请重启 mistral。", en: "mistral's settings are corrupted. Restart mistral.", action: ACTION_MANAGER },
  insufficient_disk_space: { zh: "磁盘空间不足，请清理后重试。", en: "Not enough disk space. Free some space and retry.", action: ACTION_MANAGER },
  model_file_invalid: { zh: "本地模型文件损坏或不完整。", en: "The local model file is corrupted or incomplete.", action: ACTION_INSTANCES },
  model_shard_missing: { zh: "本地模型缺少分片文件。", en: "The local model is missing shard files.", action: ACTION_INSTANCES },
  rate_limited: {
    zh: "请求过于频繁，请稍后再试。",
    en: "Too many requests. Please try again shortly.",
  },
  method_not_allowed: {
    zh: "接口不支持当前的请求方式。",
    en: "HTTP method is not allowed for this endpoint.",
  },
  endpoint_unknown: {
    zh: "未知的管理器接口，请检查扩展与管理器版本是否匹配。",
    en: "Unknown manager endpoint. Check version compatibility.",
    action: ACTION_MANAGER,
  },
  invalid_json: {
    zh: "请求数据格式无效，请重试。",
    en: "Invalid JSON request body. Please retry.",
  },
  invalid_request: {
    zh: "请求格式或参数无效，请检查后重试。",
    en: "Invalid request format or parameters. Check and try again.",
  },
  invalid_ui_events: {
    zh: "诊断事件格式无效，已跳过上报。",
    en: "Invalid diagnostic event payload.",
  },
  confirmation_required: {
    zh: "此操作需要在 mistral 中确认后才能继续。",
    en: "Confirmation is required in mistral before proceeding.",
    action: ACTION_MANAGER,
  },
  desktop_action_required: {
    zh: "此操作请在 mistral 桌面窗口中完成。",
    en: "Please complete this action in the mistral desktop window.",
    action: ACTION_MANAGER,
  },
  desktop_inprocess_only: {
    zh: "此操作仅限 mistral 桌面端进程内使用。",
    en: "This action is only available inside the mistral desktop app.",
    action: ACTION_MANAGER,
  },
  platform_browser_open_unavailable: {
    zh: "当前环境无法自动打开系统浏览器，请手动访问管理页。",
    en: "Could not open the system browser automatically.",
  },
  platform_unsupported: {
    zh: "当前操作系统暂不支持此功能。",
    en: "This feature is not supported on the current platform.",
  },

  // 本地引擎、部署与模型资产补齐
  engine_connection_failed: {
    zh: "无法连接到本地推理引擎，请在 mistral 查看部署状态。",
    en: "Could not connect to the local inference engine. Check mistral deployments.",
    action: ACTION_INSTANCES,
  },
  engine_missing: {
    zh: "尚未安装本地推理引擎，请在 mistral 下载。",
    en: "Local inference engine is missing. Download it in mistral.",
    action: ACTION_INSTANCES,
  },
  engine_binary_missing: {
    zh: "本地推理引擎可执行文件缺失，请重新安装引擎。",
    en: "Local inference engine binary is missing. Reinstall the engine in mistral.",
    action: ACTION_INSTANCES,
  },
  engine_not_ready: {
    zh: "本地推理引擎尚未就绪，请稍候重试。",
    en: "Local inference engine is not ready yet. Retry shortly.",
    action: ACTION_INSTANCES,
  },
  deployment_busy: {
    zh: "该部署实例正忙，请等待当前任务完成。",
    en: "This deployment is busy. Wait for the current operation to finish.",
    action: ACTION_INSTANCES,
  },
  deployment_id_reserved: {
    zh: "该部署 ID 为保留名称，请换一个名称。",
    en: "This deployment ID is reserved. Choose another name.",
    action: ACTION_INSTANCES,
  },
  invalid_deployment_id: {
    zh: "部署 ID 格式无效，请检查后重试。",
    en: "Invalid deployment ID format.",
    action: ACTION_INSTANCES,
  },
  stop_before_switch: {
    zh: "切换前请先停止正在运行的本地模型实例。",
    en: "Stop the running local model instance before switching.",
    action: ACTION_INSTANCES,
  },
  previous_engine_missing: {
    zh: "没有可回滚的上一版本推理引擎。",
    en: "No previous runtime version is available to roll back to.",
    action: ACTION_INSTANCES,
  },
  previous_model_missing: {
    zh: "没有可回滚的上一版本模型。",
    en: "No previous model version is available to roll back to.",
    action: ACTION_INSTANCES,
  },
  asset_missing: {
    zh: "找不到所需的资产文件，请在 mistral 重新下载。",
    en: "Required asset file is missing. Download it again in mistral.",
    action: ACTION_INSTANCES,
  },
  asset_signature_invalid: {
    zh: "下载文件签名校验未通过，已停止安装。",
    en: "Asset signature verification failed. Installation aborted.",
    action: ACTION_MANAGER,
  },
  official_digest_missing: {
    zh: "缺少官方完整性摘要，无法安全安装该文件。",
    en: "Official integrity digest is missing; cannot install safely.",
    action: ACTION_MANAGER,
  },
  manifest_invalid: {
    zh: "更新或资产清单格式无效，请稍后重试。",
    en: "Asset or update manifest is invalid. Retry later.",
    action: ACTION_MANAGER,
  },
  supplement_repository_required: {
    zh: "需要配置签名补充构建仓库地址。",
    en: "A signed supplement repository is required.",
    action: ACTION_MANAGER,
  },
  download_connection_failed: {
    zh: "下载连接中断，请检查网络或镜像设置后重试。",
    en: "Download connection failed. Check your network or mirror settings.",
    action: ACTION_MANAGER,
  },
  installation_in_progress: {
    zh: "已有安装任务正在运行，请等待完成。",
    en: "An installation is already in progress. Wait for it to finish.",
    action: ACTION_MANAGER,
  },
  task_in_progress: {
    zh: "已有后台任务正在运行，请等待完成后重试。",
    en: "Another background task is already running. Retry after it finishes.",
    action: ACTION_MANAGER,
  },
  operation_failed: {
    zh: "后台任务未能完成，请重试。",
    en: "Background task failed. Please retry.",
    action: ACTION_MANAGER,
  },
  invalid_asset: {
    zh: "所选资产无效，请刷新列表后重试。",
    en: "Invalid asset selection. Refresh the list and retry.",
    action: ACTION_INSTANCES,
  },
  invalid_backend: {
    zh: "不支持指定的硬件加速后端。",
    en: "Unsupported acceleration backend.",
    action: ACTION_INSTANCES,
  },
  backend_invalid: {
    zh: "不支持指定的硬件加速后端。",
    en: "Unsupported acceleration backend.",
    action: ACTION_INSTANCES,
  },
  invalid_kind: {
    zh: "不支持的资产或任务类型。",
    en: "Unsupported asset or task type.",
    action: ACTION_MANAGER,
  },
  invalid_language: {
    zh: "不支持的界面或目标语言代码。",
    en: "Unsupported language code.",
    action: ACTION_MANAGER,
  },
  invalid_theme: {
    zh: "不支持的主题设置。",
    en: "Unsupported theme setting.",
    action: ACTION_MANAGER,
  },
  invalid_idle_minutes: {
    zh: "空闲自动卸载时间无效。",
    en: "Invalid idle unload timeout value.",
    action: ACTION_MANAGER,
  },
  invalid_mirror: {
    zh: "镜像地址格式无效，请检查后重试。",
    en: "Invalid mirror URL format.",
    action: ACTION_MANAGER,
  },
  invalid_repository: {
    zh: "仓库名称或地址无效。",
    en: "Invalid repository identifier or URL.",
    action: ACTION_MANAGER,
  },
  invalid_tuning: {
    zh: "推理参数配置无效，请检查数值范围。",
    en: "Invalid inference tuning parameters.",
    action: ACTION_INSTANCES,
  },
  invalid_isq: {
    zh: "不支持的量化档位（ISQ）设置。",
    en: "Unsupported ISQ quantization setting.",
    action: ACTION_INSTANCES,
  },
  invalid_kv_cache: {
    zh: "不支持的 KV 缓存类型。",
    en: "Unsupported KV cache setting.",
    action: ACTION_INSTANCES,
  },
  paged_attention_memory_unsupported: {
    zh: "当前后端不支持 PagedAttention 显存参数。",
    en: "PagedAttention memory settings are not supported on this backend.",
    action: ACTION_INSTANCES,
  },
  model_unknown: {
    zh: "找不到指定的模型，请刷新列表。",
    en: "Model not found. Refresh the list.",
    action: ACTION_INSTANCES,
  },
  model_in_use: {
    zh: "该模型正被部署使用，请先停止或删除相关部署。",
    en: "This model is in use by a deployment. Stop or remove it first.",
    action: ACTION_INSTANCES,
  },
  model_files_missing: {
    zh: "模型目录缺少必要文件，请重新下载或导入。",
    en: "Required model files are missing. Re-download or re-import.",
    action: ACTION_INSTANCES,
  },
  model_weights_missing: {
    zh: "找不到模型权重文件，请检查目录。",
    en: "Model weight files are missing. Check the directory.",
    action: ACTION_INSTANCES,
  },
  model_support_files_missing: {
    zh: "缺少分词器或配置文件等模型附属文件。",
    en: "Tokenizer or config files required by the model are missing.",
    action: ACTION_INSTANCES,
  },
  model_format_unsupported: {
    zh: "不支持该模型文件格式。",
    en: "Unsupported model file format.",
    action: ACTION_INSTANCES,
  },
  model_index_invalid: {
    zh: "模型分片索引文件无效或已损坏。",
    en: "Model shard index file is invalid or corrupted.",
    action: ACTION_INSTANCES,
  },
  model_symlink_unsupported: {
    zh: "模型导入不支持符号链接，请使用实际文件。",
    en: "Symbolic links are not supported during model import.",
    action: ACTION_INSTANCES,
  },
  invalid_model_path: {
    zh: "模型路径无效，请检查目录是否存在。",
    en: "Invalid model path. Verify the directory exists.",
    action: ACTION_INSTANCES,
  },
  directory_missing: {
    zh: "找不到指定的目录。",
    en: "Specified directory does not exist.",
    action: ACTION_MANAGER,
  },
  process_supervision_failed: {
    zh: "本地推理进程托管异常，请在 mistral 查看日志。",
    en: "Local engine process supervision failed. Check logs in mistral.",
    action: ACTION_INSTANCES,
  },

  // OCR、存储、凭据与系统补齐
  ocr_not_installed: {
    zh: "尚未安装本地 OCR 引擎，请在 mistral 安装后再试。",
    en: "Local OCR engine is not installed. Install it in mistral first.",
    action: ACTION_MANAGER,
  },
  ocr_empty_text: {
    zh: "图片中未识别到可翻译的文字。",
    en: "No translatable text was detected in the image.",
  },
  ocr_failed: {
    zh: "本地 OCR 识别失败，请重试或在 mistral 排查。",
    en: "Local OCR failed. Retry or inspect mistral.",
    action: ACTION_MANAGER,
  },
  storage_unavailable: {
    zh: "翻译缓存暂时不可用，请稍后再试。",
    en: "Translation cache is unavailable right now. Retry shortly.",
    action: ACTION_MANAGER,
  },
  invalid_cache_budget: {
    zh: "缓存容量上限无效。",
    en: "Invalid cache budget value.",
    action: ACTION_MANAGER,
  },
  invalid_clear_target: {
    zh: "要清理的范围不明确，请重试。",
    en: "Invalid cache clear target. Please retry.",
    action: ACTION_MANAGER,
  },
  invalid_revision_key: {
    zh: "修订标识无效或已过期，请刷新列表后重试。",
    en: "The revision key is invalid or expired. Refresh and retry.",
    action: ACTION_MANAGER,
  },
  cleanup_failed: {
    zh: "清理旧文件失败，请检查文件是否被占用。",
    en: "Failed to clean up old files. Check if files are in use.",
    action: ACTION_MANAGER,
  },
  legacy_cleanup_forbidden: {
    zh: "不允许清理该目录，仅支持删除旧版残留数据目录。",
    en: "Cleanup is restricted to recognized legacy data directories.",
    action: ACTION_MANAGER,
  },
  data_dir_locked: {
    zh: "数据目录被另一个 mistral 实例占用。",
    en: "Data directory is locked by another mistral instance.",
    action: ACTION_MANAGER,
  },
  settings_write_failed: {
    zh: "保存设置失败，请检查磁盘空间和写入权限。",
    en: "Failed to save settings. Check disk space and permissions.",
    action: ACTION_MANAGER,
  },
  state_file_empty: {
    zh: "状态文件为空，已跳过读取。",
    en: "State file is empty.",
  },
  credential_decrypt_failed: {
    zh: "无法解密已保存的凭据，请重新填写密钥。",
    en: "Could not decrypt stored credentials. Re-enter your key.",
    action: ACTION_CHANNELS,
  },
  credential_store_failed: {
    zh: "无法保存到系统钥匙串，请检查系统权限。",
    en: "Could not save credentials to the system keychain.",
    action: ACTION_MANAGER,
  },
  credential_store_unsupported: {
    zh: "当前系统不支持安全凭据存储。",
    en: "Secure credential storage is not supported on this system.",
    action: ACTION_MANAGER,
  },
  autostart_failed: {
    zh: "开机自启设置写入失败，请检查系统权限。",
    en: "Failed to update login auto-start registration.",
    action: ACTION_MANAGER,
  },
  admin_required: {
    zh: "此操作仅限管理员执行。",
    en: "Administrator access is required for this action.",
    action: ACTION_MANAGER,
  },
  glossary_limit_reached: {
    zh: "术语表已达 2000 条上限。",
    en: "Glossary limit of 2000 entries reached.",
    action: ACTION_MANAGER,
  },
  glossary_invalid_entry: {
    zh: "术语或译名无效。",
    en: "Invalid glossary entry.",
    action: ACTION_MANAGER,
  },
  glossary_entry_not_found: {
    zh: "找不到对应的术语词条。",
    en: "Glossary entry not found.",
    action: ACTION_MANAGER,
  },
  glossary_batch_too_large: {
    zh: "一次最多批量处理 500 条术语，请分批操作。",
    en: "Up to 500 glossary entries can be processed at once.",
    action: ACTION_MANAGER,
  },
  glossary_term_exists: {
    zh: "该目标语言下已存在相同术语，请在术语表中编辑现有词条。",
    en: "This term already exists in the target language glossary.",
    action: ACTION_MANAGER,
  },
  payload_too_large: {
    zh: "请求内容超出大小限制，请拆分后重试。",
    en: "Request payload is too large. Split it and retry.",
  },
  purge_scan_no_progress: {
    zh: "缓存清理扫描未取得进展，已中止。",
    en: "Cache purge scan made no progress and was stopped.",
    action: ACTION_MANAGER,
  },
  streaming_unsupported: {
    zh: "当前通道不支持流式推送。",
    en: "Streaming is not supported on this transport.",
    action: ACTION_MANAGER,
  },
  glossary_batch_not_found: {
    zh: "找不到对应的整理批次记录。",
    en: "Glossary curation batch not found.",
    action: ACTION_MANAGER,
  },
  glossary_batch_already_undone: {
    zh: "该整理批次已撤销。",
    en: "This curation batch was already undone.",
    action: ACTION_MANAGER,
  },
  glossary_invalid_curate_config: {
    zh: "术语整理设置无效。",
    en: "Invalid glossary curation settings.",
    action: ACTION_MANAGER,
  },
  glossary_curate_running: {
    zh: "术语整理正在进行中。",
    en: "Glossary curation is already running.",
    action: ACTION_MANAGER,
  },
  app_closed: {
    zh: "本地管理器正在关闭或已退出，请重新打开后再试。",
    en: "Local manager is closing or has stopped. Reopen it and try again.",
    action: ACTION_MANAGER,
  },
  auth_store_unavailable: {
    zh: "管理器授权数据库暂时不可用，请重启 mistral。",
    en: "Manager authorization store is unavailable. Restart mistral.",
    action: ACTION_MANAGER,
  },
  auth_unavailable: {
    zh: "管理器鉴权服务暂时不可用，请稍后重试。",
    en: "Manager authorization service is temporarily unavailable. Retry shortly.",
    action: ACTION_MANAGER,
  },
  auth_write_failed: {
    zh: "写入授权记录失败，请检查管理器数据目录权限或磁盘空间。",
    en: "Failed to write authorization record. Check data directory permissions and disk space.",
    action: ACTION_MANAGER,
  },
  client_not_found: {
    zh: "找不到当前客户端授权，请重新与管理器配对。",
    en: "Client authorization was not found. Pair with the manager again.",
    action: ACTION_PAIR,
  },
  credential_account_missing: {
    zh: "凭据引用缺少账号标识，请在管理器中重新保存密钥。",
    en: "Credential reference is missing an account identifier. Re-save the key in mistral.",
    action: ACTION_CHANNELS,
  },
  credential_delete_failed: {
    zh: "删除系统钥匙串中的旧凭据失败，请在管理器中重试。",
    en: "Failed to delete the old credential from the system keychain. Retry in mistral.",
    action: ACTION_MANAGER,
  },
  credential_interaction_not_allowed: {
    zh: "系统钥匙串已锁定或拒绝交互，请解锁系统钥匙串后重试。",
    en: "System keychain is locked or disallows interaction. Unlock it and try again.",
    action: ACTION_MANAGER,
  },
  credential_not_found: {
    zh: "系统钥匙串中找不到密钥，请在管理器中重新保存。",
    en: "Key was not found in the system keychain. Re-save it in mistral.",
    action: ACTION_CHANNELS,
  },
  credential_timeout: {
    zh: "访问系统钥匙串超时，请处理系统提示后重试。",
    en: "Timed out accessing the system keychain. Handle any system prompt and retry.",
    action: ACTION_MANAGER,
  },
  insufficient_scope: {
    zh: "当前配对授权权限不足，请重新与管理器配对。",
    en: "Current grant lacks permission for this action. Pair with the manager again.",
    action: ACTION_PAIR,
  },
  internal_error: {
    zh: "本地管理器内部出错，请稍后重试或打开管理器排查。",
    en: "Local manager encountered an internal error. Retry or inspect mistral.",
    action: ACTION_MANAGER,
  },
  invalid_client_api_version: {
    zh: "客户端接口版本无效，请更新扩展或 mistral 后重试。",
    en: "Invalid client API version. Update the extension or mistral and retry.",
    action: ACTION_MANAGER,
  },
  invalid_policy: {
    zh: "客户端授权策略无效，请在管理器中检查授权设置。",
    en: "Invalid client authorization policy. Check authorization settings in mistral.",
    action: ACTION_MANAGER,
  },
  not_a_client: {
    zh: "该操作仅适用于已配对的客户端授权。",
    en: "This action only applies to paired client grants.",
    action: ACTION_MANAGER,
  },
  pairing_in_progress: {
    zh: "该配对请求正在审批中，请稍候。",
    en: "This pairing request is already being approved. Please wait.",
    action: ACTION_PAIR,
  },
  plugin_managed_extension: {
    zh: "当前由宿主插件托管，不支持从管理器打开扩展目录。",
    en: "Managed by the host plugin; opening the extension directory is disabled.",
    action: ACTION_MANAGER,
  },
  plugin_managed_lifecycle: {
    zh: "当前由宿主插件托管启停与自启动，请在宿主中设置。",
    en: "Lifecycle and login auto-start are managed by the host plugin.",
    action: ACTION_MANAGER,
  },
  plugin_managed_storage: {
    zh: "当前由宿主插件托管数据目录，不支持清理旧版残留目录。",
    en: "Storage is managed by the host plugin; legacy cleanup is disabled.",
    action: ACTION_MANAGER,
  },
  plugin_managed_ui: {
    zh: "当前由宿主插件托管界面，不支持单独打开管理台窗口。",
    en: "UI is managed by the host plugin; opening a standalone window is disabled.",
    action: ACTION_MANAGER,
  },
  plugin_managed_updates: {
    zh: "当前由宿主插件托管更新，请在宿主中检查并升级。",
    en: "Updates are managed by the host plugin. Check for updates in the host.",
    action: ACTION_MANAGER,
  },
  quit_timeout: {
    zh: "本地管理器退出超时，请稍候或手动关闭后重试。",
    en: "Timed out waiting for local manager to quit. Wait or close it manually.",
    action: ACTION_MANAGER,
  },
  secrets_file_empty: {
    zh: "管理器密钥文件为空，请打开管理器检查配置。",
    en: "Manager secrets file is empty. Open mistral to check settings.",
    action: ACTION_MANAGER,
  },
  secrets_schema_unsupported: {
    zh: "管理器密钥文件版本不受支持，请升级 mistral。",
    en: "Manager secrets file version is unsupported. Update mistral.",
    action: ACTION_MANAGER,
  },
  trailing_json: {
    zh: "请求包含多余数据，请更新扩展或重试。",
    en: "Request contained trailing JSON data. Update the extension or retry.",
    action: ACTION_MANAGER,
  },
  glossary_curate_invalid_json: {
    zh: "整理模型返回的 JSON 格式无效。",
    en: "Curate model returned invalid JSON.",
    action: ACTION_MANAGER,
  },
  curate_model_unavailable: {
    zh: "整理模型当前不可用。",
    en: "Curation model is unavailable.",
    action: ACTION_MANAGER,
  },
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
    const prefix = m[1];
    const status = Number(m[2]);
    if (prefix === "local_http_") {
      return {
        code,
        message: en
          ? `Local mistral encountered an error (HTTP ${status}). Restart mistral and try again.`
          : `本地 mistral 出错了（HTTP ${status}），请重启 mistral 后重试。`,
        isCancelled: false,
        action: {
          kind: ACTION_MANAGER.kind,
          route: ACTION_MANAGER.route,
          label: en ? ACTION_MANAGER.enLabel : ACTION_MANAGER.zhLabel,
        },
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
          ? `${targetEn} rejected authentication or access (HTTP ${status}). Check your key and permissions.`
          : `${targetZh}拒绝鉴权或访问（HTTP ${status}），请检查渠道密钥或权限。`,
        isCancelled: false,
        action: {
          kind: ACTION_CHANNELS.kind,
          route: ACTION_CHANNELS.route,
          label: en ? ACTION_CHANNELS.enLabel : ACTION_CHANNELS.zhLabel,
        },
      };
    }
    if (status === 404) {
      return {
        code,
        message: en
          ? `${targetEn} returned 404 Not Found. Check the configured URL or model name.`
          : `${targetZh}返回 404 未找到，请检查地址、模型或仓库名称。`,
        isCancelled: false,
        action: {
          kind: ACTION_CHANNELS.kind,
          route: ACTION_CHANNELS.route,
          label: en ? ACTION_CHANNELS.enLabel : ACTION_CHANNELS.zhLabel,
        },
      };
    }
    if (status === 413) {
      return {
        code,
        message: en
          ? `${targetEn} rejected the request as too large (HTTP 413).`
          : `${targetZh}提示单次请求内容过大（HTTP 413）。`,
        isCancelled: false,
        action: {
          kind: ACTION_MANAGER.kind,
          route: ACTION_MANAGER.route,
          label: en ? ACTION_MANAGER.enLabel : ACTION_MANAGER.zhLabel,
        },
      };
    }
    if (status === 400 || status === 422) {
      return {
        code,
        message: en
          ? `${targetEn} rejected the request parameters (HTTP ${status}). Check model and endpoint settings.`
          : `${targetZh}拒绝了请求参数（HTTP ${status}），请核对模型名称与接口兼容性。`,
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
          ? `${targetEn} reached its rate limit (HTTP 429). Please retry shortly.`
          : `${targetZh}触发请求频率或配额限制（HTTP 429），请稍后重试。`,
        isCancelled: false,
        action: {
          kind: ACTION_CHANNELS.kind,
          route: ACTION_CHANNELS.route,
          label: en ? ACTION_CHANNELS.enLabel : ACTION_CHANNELS.zhLabel,
        },
      };
    }
    if (status >= 500) {
      return {
        code,
        message: en
          ? `${targetEn} encountered a server error (HTTP ${status}). Please retry shortly.`
          : `${targetZh}暂时不可用或内部异常（HTTP ${status}），请稍后重试。`,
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
      message: en
        ? `${targetEn} returned unexpected HTTP status ${status}.`
        : `${targetZh}返回异常状态（HTTP ${status}）。`,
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
  if (/^(MANAGER_OFFLINE|manager_stopped|manager_connection_failed)$/i.test(code)) {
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
  if (/^LOCAL_RUNTIME_COOLDOWN$/i.test(code)) {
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
