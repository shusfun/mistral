// 渠道路由、缓存统计与客户端授权的接口类型，对应 contract.md 第 1.4、2、3.3 节。

export type ChannelKind = "llm" | "deepl";
export type ResolvedProtocol =
  | "openai_chat"
  | "openai_responses"
  | "anthropic"
  | "gemini";
export type ChannelProtocol = "auto" | ResolvedProtocol;
export type ModelTestStatus = "untested" | "ok" | "failed";

export interface ChannelModelItem {
  id: string;
  label?: string;
  status: ModelTestStatus;
  error?: string;
  tested_at?: string;
  /** 最近一次测试的延迟；后端没记时为空，界面只显示相对时间。 */
  latency_ms?: number;
  /** 后端自动适配后记住的参数策略（omit_temperature | max_completion_tokens | omit_thinking | thinking_level）。 */
  adaptations?: string[];
}

export interface ChannelModels {
  fetched_at?: string;
  items: ChannelModelItem[];
}

export interface ChannelParams {
  temperature: number;
  /** false 时请求不发送 temperature（由模型决定）；true 时即使为 0 也发送。 */
  temperature_set?: boolean;
  max_tokens: number;
  disable_thinking: boolean;
}

export interface ChannelView {
  id: string;
  label: string;
  kind: ChannelKind;
  protocol?: ChannelProtocol;
  base_url: string;
  has_key: boolean;
  model?: string;
  enabled: boolean;
  detected?: Record<string, ResolvedProtocol>;
  models?: ChannelModels;
  params: ChannelParams;
}

export type RouteState = "ok" | "cooldown" | "half_open" | "failed" | "disabled";

export interface RouteHealth {
  state: RouteState;
  until?: string;
  last_error?: string;
  last_error_detail?: string;
  concurrency_limit?: number;
  waiting?: number;
  active?: number;
  success_streak?: number;
  failures?: number;
  probing?: boolean;
  limit_cooldown_until?: string;
  last_latency_ms?: number;
  last_success_at?: string;
}

export interface ChannelsResponse {
  channels: ChannelView[];
  route_order: string[];
  cold_start_fastlane: boolean;
  cache_fallback_any?: boolean;
  health: Record<string, RouteHealth>;
}

/** 保存请求：api_key 省略表示沿用原值，null 表示清除。 */
export interface ChannelDraft {
  id?: string;
  label: string;
  kind: ChannelKind;
  protocol: ChannelProtocol;
  base_url: string;
  api_key?: string | null;
  model: string;
  enabled: boolean;
  params?: ChannelParams;
  /** 新增时草稿拉到的模型列表与测试结果，保存时一并写进渠道。 */
  models?: ChannelModels;
  /** 新增时草稿测试探测到的协议（按模型）。 */
  detected?: Record<string, string>;
}

/** 还没保存的渠道配置：只用来拉取模型和测试，后端不落盘、不建渠道、不写 Key。 */
export interface ChannelProbeDraft {
  kind: ChannelKind;
  protocol: ChannelProtocol;
  base_url: string;
  api_key: string;
  model?: string;
  params?: ChannelParams;
}

/** C2 探测覆盖字段：传给已有渠道时一律不落盘、不改熔断。 */
export interface ChannelProbeOverrides {
  kind?: ChannelKind;
  protocol?: ChannelProtocol;
  base_url?: string;
  api_key?: string;
}

export interface ChannelTestAttempt {
  protocol: ResolvedProtocol;
  error: string;
}

export interface ChannelTestResult {
  ok: boolean;
  protocol?: ResolvedProtocol;
  latency_ms: number;
  sample?: string;
  error?: string;
  detail?: string;
  attempts?: ChannelTestAttempt[];
  adaptations?: string[];
  channel?: ChannelView;
}

export interface ChannelModelsResponse {
  ok: boolean;
  models?: ChannelModels;
  channel?: ChannelView;
}

export interface CacheScopeStat {
  scope: string;
  route_id?: string;
  model?: string;
  model_label?: string;
  entries: number;
  bytes: number;
  hits: number;
  misses: number;
}

export interface CacheStatsResponse {
  budget_bytes: number;
  used_bytes: number;
  scopes: CacheScopeStat[];
  since: string;
}

export type CacheClearTarget =
  | { scope: string }
  | { route_id: string; model?: string }
  | { model: string }
  | { all: true };

export type ClientType = "browser_extension" | "t3_powertools";

export interface ClientGrantItem {
  id: string;
  client_type?: ClientType;
  client_id?: string;
  /** 旧版后端只有 extension_id；新版改为 client_id。 */
  extension_id?: string;
  label?: string;
  version?: string;
  created_at: string;
  connected_recent?: boolean;
  last_seen_at?: string | null;
  reported_version?: string;
}

export interface ClientPairingTicket {
  request_id: string;
  code: string;
  client_type?: ClientType;
  client_id?: string;
  client_label?: string;
  extension_id?: string;
  version?: string;
  status: string;
  /** 同一 client_type + client_id 已有授权；批准会替换旧 Token。 */
  reauthorize?: boolean;
  created_at: string;
  expires_at: string;
}

export const LOCAL_ROUTE_ID = "local";
