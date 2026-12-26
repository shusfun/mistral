import {
  ACTION_CHANNELS,
  ACTION_MANAGER,
  ACTION_PAIR,
  type PageErrorSpec,
} from "./types";

export const SYSTEM_PAGE_ERRORS: Record<string, PageErrorSpec> = {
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
