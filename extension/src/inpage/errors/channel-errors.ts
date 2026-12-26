import {
  ACTION_CHANNELS,
  ACTION_INSTANCES,
  ACTION_MANAGER,
  type PageErrorSpec,
} from "./types";

export const CHANNEL_PAGE_ERRORS: Record<string, PageErrorSpec> = {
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
};
