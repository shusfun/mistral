import {
  ACTION_INSTANCES,
  ACTION_MANAGER,
  ACTION_PAIR,
  type PageErrorSpec,
} from "./types";

export const MANAGER_PAGE_ERRORS: Record<string, PageErrorSpec> = {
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
};
