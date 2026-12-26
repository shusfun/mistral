import { ERROR_DICTIONARY } from "@shared/design-system/errors";

Object.assign(ERROR_DICTIONARY, {
  update_sources_failed: {
    zh: "所有更新来源均未通过连接或校验。请检查网络及已配置的镜像，然后重试；也可下载完整安装包保留数据升级。",
    en: "No update source could be reached and verified. Check your network and configured mirrors, then retry, or use the full installer to preserve your data.",
  },
  update_requires_installer: {
    zh: "当前版本需要使用完整安装包升级，配置和模型会保留。",
    en: "This version requires the full installer. Your settings and models will be preserved.",
  },
  update_response_invalid: {
    zh: "更新检查返回的数据不完整，请重试。",
    en: "The update check returned incomplete data. Please retry.",
  },

  // 渠道与路由
  invalid_channel_kind: { zh: "渠道类型只能是大模型或 DeepL。", en: "A channel must be an LLM or DeepL." },
  invalid_protocol: { zh: "不支持这个协议。", en: "This protocol is not supported." },
  unsupported_protocol: {
    zh: "服务不认识这几种协议。换一个协议，或检查服务地址。",
    en: "The service did not accept any supported protocol. Pick one manually or check the address.",
  },
  model_required: { zh: "请选择或输入模型。", en: "Choose or type a model." },
  unknown_channel_id: { zh: "路由里有不存在的渠道，请刷新页面。", en: "The route lists a channel that no longer exists. Refresh the page." },
  duplicate_route_id: { zh: "路由里有重复的条目，请刷新页面。", en: "The route lists the same entry twice. Refresh the page." },
  invalid_route_order: { zh: "路由顺序无效，请刷新页面后重试。", en: "The route order is invalid. Refresh and try again." },
  invalid_api_key: { zh: "Key 格式不对，请重新粘贴。", en: "The key looks malformed. Paste it again." },
  cloud_rate_limited: {
    zh: "服务限流，请稍后重试。",
    en: "The service is rate limiting requests. Please retry shortly.",
  },
  cloud_connection_failed: {
    zh: "连不上服务，请检查地址和网络。",
    en: "Could not reach the service. Check the address and your network.",
  },
  cloud_timeout: {
    zh: "云端服务响应超时，请稍后重试或切换渠道。",
    en: "Cloud service timed out. Please retry shortly or switch channels.",
  },
  cloud_response_truncated: {
    zh: "云端模型输出被截断，未能返回完整译文，请重试或调大输出上限。",
    en: "Cloud model output was truncated before finishing. Retry or increase max tokens.",
  },
  cloud_non_translation: {
    zh: "云端模型返回了非译文内容（如拒答或复述指令），已重试一次仍无效，请稍后重试或切换渠道。",
    en: "Cloud model returned a non-translation reply (e.g., refusal or echoed instructions) even after retrying. Retry or switch channels.",
  },
  models_fetch_failed: {
    zh: "拉不到模型列表。可以直接输入模型 ID。",
    en: "Could not fetch the model list. You can still type a model ID.",
  },
  models_not_supported: {
    zh: "这个服务不提供模型列表，请直接输入模型 ID。",
    en: "This service does not list its models. Type a model ID instead.",
  },

  // 缓存与修订
  invalid_clear_target: { zh: "要清理的范围不明确，请重试。", en: "Nothing to clear was specified. Try again." },
  invalid_revision_key: {
    zh: "修订标识无效或已过期，请刷新列表后重试。",
    en: "The revision key is invalid or expired. Refresh the list and try again.",
  },
  storage_unavailable: {
    zh: "翻译缓存暂时打不开，稍后再试。",
    en: "The translation cache is unavailable right now. Try again shortly.",
  },

  // 客户端配对
  invalid_client_type: { zh: "不认识的客户端类型。", en: "Unknown client type." },
  invalid_client_id: { zh: "客户端标识无效，请在客户端里重新发起配对。", en: "Invalid client ID. Start pairing again from the client." },
  pairing_not_pending: {
    zh: "该配对请求已处理或已过期，请刷新列表。",
    en: "This pairing request is no longer pending. Refresh the list.",
  },
  too_many_pending_pairings: {
    zh: "待审批配对请求过多，请先处理或拒绝现有请求。",
    en: "Too many pending pairing requests. Approve or reject existing ones first.",
  },

  // 更新、OCR、导入与窗口（V2-B2）
  image_preview_failed: { zh: "打不开图片预览窗口，请关闭后重试。", en: "Could not open the image preview. Close it and try again." },
  branding_shortcut_conflict: { zh: "桌面快捷方式名称冲突，请删除旧的 mistral 快捷方式后重试。", en: "A desktop shortcut with the same name exists. Remove the old mistral shortcut and retry." },
  update_not_ready: { zh: "还没有下载好的更新，请先检查并下载更新。", en: "No update is ready yet. Check for updates and download first." },
  updater_unavailable: { zh: "更新组件暂时不可用，请重启 mistral 后重试。", en: "The updater is temporarily unavailable. Restart mistral and try again." },
  update_download_failed: { zh: "更新包下载失败，请检查网络后重试。", en: "Could not download the update. Check your network and retry." },
  update_restart_failed: { zh: "无法重启以完成更新，请手动退出 mistral 后重新打开。", en: "Could not restart to finish the update. Quit and reopen mistral." },
  pending_restart: { zh: "更新已就绪，重启 mistral 即可完成更新。", en: "Update is ready. Restart mistral to finish." },
  invalid_source: { zh: "请求来源无效，请刷新页面后重试。", en: "Invalid request source. Refresh and try again." },
  manager_window_unavailable: { zh: "打不开 mistral 管理台窗口，请从系统托盘打开 mistral。", en: "Could not open the mistral window. Open mistral from the system tray." },
  import_failed: { zh: "导入本地模型失败，请确认文件完整后重试。", en: "Could not import the local model. Check the file and retry." },
  state_corrupt: { zh: "mistral 的配置文件损坏，已无法读取，请重启 mistral；仍不行请导出诊断。", en: "mistral's settings file is corrupted. Restart mistral; if it persists, export diagnostics." },

  // 后端接口与内部状态补齐
  channel_stale: {
    zh: "渠道配置已被更新，请刷新后重试。",
    en: "Channel configuration changed in the meantime. Refresh and try again.",
  },
  cleanup_failed: {
    zh: "清理旧文件失败，请检查文件是否被占用或重试。",
    en: "Failed to clean up old files. Check if files are in use and try again.",
  },
  confirmation_required: {
    zh: "此操作需要确认后才能继续。",
    en: "Confirmation is required before proceeding.",
  },
  credential_store_unsupported: {
    zh: "当前系统不支持安全凭据存储，无法保存密钥。",
    en: "Secure credential storage is not supported on this system.",
  },
  directory_missing: {
    zh: "找不到指定的目录，请检查路径是否存在。",
    en: "The specified directory does not exist. Check the path and retry.",
  },
  duplicate_segment_index: {
    zh: "请求里包含重复的段落编号，请重试。",
    en: "The request contains duplicate segment indices. Please retry.",
  },
  empty_source: {
    zh: "源文本为空，请填写内容后再试。",
    en: "Source text is empty. Enter text and try again.",
  },
  forbidden: {
    zh: "当前请求没有执行此操作的权限。",
    en: "This request is not permitted to perform the action.",
  },
  invalid_cache_budget: {
    zh: "缓存容量上限无效，请输入合法的大小数值。",
    en: "Invalid cache budget. Enter a valid size limit.",
  },
  invalid_request: {
    zh: "请求格式或参数无效，请检查后重试。",
    en: "Invalid request format or parameters. Check and try again.",
  },
  invalid_route: {
    zh: "指定的路由配置无效，请刷新页面后重试。",
    en: "Invalid route configuration. Refresh and try again.",
  },
  invalid_segment_index: {
    zh: "段落编号无效，请重试。",
    en: "Invalid segment index. Please retry.",
  },
  legacy_cleanup_forbidden: {
    zh: "不允许清理该目录，仅支持删除旧版残留数据目录。",
    en: "Cleanup is restricted to recognized legacy data directories.",
  },
  method_not_allowed: {
    zh: "接口不支持当前的请求方式。",
    en: "HTTP method is not allowed for this endpoint.",
  },
  paged_attention_memory_unsupported: {
    zh: "当前后端或设备不支持 PagedAttention 显存参数，请关闭或改用默认设置。",
    en: "PagedAttention memory settings are not supported on this backend or device.",
  },
  platform_browser_open_unavailable: {
    zh: "当前环境无法自动打开系统浏览器，请手动复制地址访问。",
    en: "Could not open the system browser automatically. Copy and open the URL manually.",
  },
  rate_limited: {
    zh: "请求过于频繁，请稍后再试。",
    en: "Too many requests. Please try again shortly.",
  },
  single_text_model: {
    zh: "当前为单文本模型，请使用对应的推理接口。",
    en: "This model accepts single text input only.",
  },
  state_file_empty: {
    zh: "状态文件为空，已跳过读取。",
    en: "State file is empty.",
  },
  stream_id_conflict: {
    zh: "流式请求标识冲突，请重新发起翻译。",
    en: "Stream identifier conflict. Please start a new translation.",
  },
  translation_model_not_ready: {
    zh: "翻译模型尚未就绪，请等待加载完成或检查部署状态。",
    en: "Translation model is not ready yet. Wait for loading or check deployments.",
  },
  tokenizer_local_fallback: {
    zh: "未找到本地分词器且补下载失败，本次已退回在线获取分词器（可能拖慢冷启动或受网络影响）。",
    en: "Local tokenizer is missing and could not be downloaded; fell back to online tokenizer resolution (cold starts may be slower).",
  },
  tokenizer_metadata_missing: {
    zh: "未能获取分词器文件的校验信息，请稍后重试。",
    en: "Could not retrieve tokenizer file metadata. Please retry shortly.",
  },
  tokenizer_invalid: {
    zh: "下载的分词器文件无效或为空，已清理。",
    en: "The downloaded tokenizer file is invalid or empty and was discarded.",
  },
  // G2 术语表与整理模型
  admin_required: {
    zh: "此操作仅限管理员执行。",
    en: "Administrator access is required for this action.",
  },
  glossary_limit_reached: {
    zh: "术语表已达 2000 条上限，请先删除或驳回部分词条后再新增。",
    en: "Glossary limit of 2000 entries reached. Remove or reject entries before adding more.",
  },
  glossary_invalid_entry: {
    zh: "术语或译名不能为空，且需符合长度限制。",
    en: "Term and translation must be non-empty and within length limits.",
  },
  glossary_entry_not_found: {
    zh: "找不到对应的术语词条，请刷新列表后重试。",
    en: "Glossary entry not found. Refresh the list and try again.",
  },
  glossary_batch_not_found: {
    zh: "找不到对应的整理批次记录。",
    en: "Glossary curation batch not found.",
  },
  glossary_batch_already_undone: {
    zh: "该整理批次已经撤销过了。",
    en: "This curation batch has already been undone.",
  },
  glossary_invalid_curate_config: {
    zh: "术语整理设置无效，请检查频率、时间窗与每日调用上限（0–500）。",
    en: "Invalid curation settings. Check frequency, schedule window, and daily call limit (0–500).",
  },
  glossary_curate_running: {
    zh: "术语整理正在进行中，请稍候完成后再试。",
    en: "Glossary curation is already running. Please wait for it to finish.",
  },
  glossary_curate_invalid_json: {
    zh: "整理模型返回的 JSON 格式无效，本次未写入任何词条。",
    en: "Curate model returned invalid JSON; no glossary entries were written.",
  },
  curate_model_unavailable: {
    zh: "所选整理模型当前不可用，已跳过本次整理。",
    en: "The selected curation model is unavailable; this run was skipped.",
  },

  // 鉴权、凭据、客户端与生命周期补齐
  app_closed: {
    zh: "管理器正在关闭或已退出，请重新打开后再试。",
    en: "The manager is closing or has stopped. Reopen it and try again.",
  },
  auth_store_unavailable: {
    zh: "客户端授权数据库暂时不可用，请重启 mistral 后重试。",
    en: "The client authorization store is unavailable. Restart mistral and try again.",
  },
  auth_unavailable: {
    zh: "鉴权服务暂时不可用，请稍后重试。",
    en: "Authorization service is temporarily unavailable. Try again shortly.",
  },
  auth_write_failed: {
    zh: "写入客户端授权记录失败，请检查数据目录权限或磁盘空间后重试。",
    en: "Failed to save client authorization data. Check data directory permissions and disk space.",
  },
  client_not_found: {
    zh: "找不到对应的客户端授权记录，请刷新列表后重试。",
    en: "Client authorization was not found. Refresh the list and try again.",
  },
  credential_account_missing: {
    zh: "凭据引用缺少账号标识，请重新保存 API Key。",
    en: "Credential reference is missing an account identifier. Re-save your API key.",
  },
  credential_delete_failed: {
    zh: "无法从系统钥匙串删除旧凭据，请稍后重试或手动清理。",
    en: "Could not delete the old credential from the system keychain. Retry or remove it manually.",
  },
  credential_interaction_not_allowed: {
    zh: "系统钥匙串当前已锁定或不允许交互，请解锁系统钥匙串后重试。",
    en: "The system keychain is locked or disallows interaction. Unlock it and try again.",
  },
  credential_not_found: {
    zh: "系统钥匙串中找不到对应的凭据，请重新填写并保存密钥。",
    en: "The credential was not found in the system keychain. Enter and save the key again.",
  },
  credential_timeout: {
    zh: "访问系统钥匙串超时，请确认系统弹窗已处理后重试。",
    en: "Timed out accessing the system keychain. Complete any system prompt and try again.",
  },
  insufficient_scope: {
    zh: "当前令牌权限不足，请使用管理员权限或重新配对授权。",
    en: "The current token lacks permission for this action. Use admin access or re-authorize the client.",
  },
  internal_error: {
    zh: "管理器内部出错，请稍后重试；若持续出现请导出诊断。",
    en: "An internal manager error occurred. Retry, or export diagnostics if it persists.",
  },
  invalid_client_api_version: {
    zh: "客户端接口版本号无效，请升级客户端或管理器后重试。",
    en: "Invalid client API version header. Update the client or manager and try again.",
  },
  invalid_policy: {
    zh: "客户端授权策略无效，请检查设置后重试。",
    en: "Invalid client authorization policy. Check the settings and try again.",
  },
  invalid_update_sidecar: {
    zh: "更新包中的辅助程序路径无效或存在异常，已拒绝安装，请重新下载更新。",
    en: "The update helper file path is invalid and installation was rejected. Re-download the update.",
  },
  not_a_client: {
    zh: "该操作仅适用于已配对的客户端授权，不支持管理员令牌。",
    en: "This action only applies to paired client grants, not the admin token.",
  },
  pairing_in_progress: {
    zh: "该配对请求正在审批中，请稍候刷新。",
    en: "This pairing request is already being approved. Refresh shortly.",
  },
  plugin_managed_ui: {
    zh: "当前由宿主插件托管界面，不支持单独打开管理台窗口。",
    en: "The UI is managed by the host plugin; opening a standalone window is disabled.",
  },
  quit_timeout: {
    zh: "管理器退出超时，请稍候或从任务管理器手动结束进程。",
    en: "Timed out waiting for the manager to quit. Wait a moment or close it manually.",
  },
  secrets_file_empty: {
    zh: "密钥配置文件为空，已跳过读取。",
    en: "The secrets file is empty and was skipped.",
  },
  secrets_schema_unsupported: {
    zh: "密钥配置文件版本不受支持，请升级 mistral 后再打开。",
    en: "The secrets file version is not supported. Update mistral and try again.",
  },
  token_expired: {
    zh: "访问令牌已过期，请在客户端重新配对或续期授权。",
    en: "The access token has expired. Re-pair or renew authorization in the client.",
  },
  token_revoked: {
    zh: "访问令牌已被撤销，请在客户端重新发起配对。",
    en: "The access token has been revoked. Start pairing again from the client.",
  },
  trailing_json: {
    zh: "请求体包含多余的 JSON 内容，请检查请求格式后重试。",
    en: "Request body contains extra trailing JSON data. Check the payload and try again.",
  },
});
