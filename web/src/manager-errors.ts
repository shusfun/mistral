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
  channel_not_found: { zh: "这个渠道已经被删除，请刷新页面。", en: "This channel no longer exists. Refresh the page." },
  unknown_channel_id: { zh: "路由里有不存在的渠道，请刷新页面。", en: "The route lists a channel that no longer exists. Refresh the page." },
  duplicate_route_id: { zh: "路由里有重复的条目，请刷新页面。", en: "The route lists the same entry twice. Refresh the page." },
  invalid_route_order: { zh: "路由顺序无效，请刷新页面后重试。", en: "The route order is invalid. Refresh and try again." },
  invalid_api_key: { zh: "Key 格式不对，请重新粘贴。", en: "The key looks malformed. Paste it again." },
  cloud_rate_limited: {
    zh: "服务限流了，稍后会自动重试。",
    en: "The service is rate limiting requests. It will be retried shortly.",
  },
  cloud_connection_failed: {
    zh: "连不上服务，请检查地址和网络。",
    en: "Could not reach the service. Check the address and your network.",
  },
  models_fetch_failed: {
    zh: "拉不到模型列表。可以直接输入模型 ID。",
    en: "Could not fetch the model list. You can still type a model ID.",
  },
  models_not_supported: {
    zh: "这个服务不提供模型列表，请直接输入模型 ID。",
    en: "This service does not list its models. Type a model ID instead.",
  },

  // 缓存
  invalid_clear_target: { zh: "要清理的范围不明确，请重试。", en: "Nothing to clear was specified. Try again." },
  storage_unavailable: {
    zh: "翻译缓存暂时打不开，稍后再试。",
    en: "The translation cache is unavailable right now. Try again shortly.",
  },

  // 客户端配对
  invalid_client_type: { zh: "不认识的客户端类型。", en: "Unknown client type." },
  invalid_client_id: { zh: "客户端标识无效，请在客户端里重新发起配对。", en: "Invalid client ID. Start pairing again from the client." },
  pairing_not_found: {
    zh: "这个配对请求已经过期，请在客户端里重新发起。",
    en: "This pairing request has expired. Start again from the client.",
  },
});
