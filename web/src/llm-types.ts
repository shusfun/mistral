// 渠道路由接口类型；领域枚举从共享契约单一真源导入。
import type {
  ChannelKind,
  ChannelProtocol,
  RouteState,
} from "@shared/domain-contract.gen";

export type { ChannelKind, ChannelProtocol, RouteState };
export type ResolvedProtocol = Exclude<ChannelProtocol, "auto">;
export type ModelTestStatus = "untested" | "ok" | "failed";

export interface ChannelModelItem {
  id: string;
  label?: string;
  status: ModelTestStatus;
  error?: string;
  tested_at?: string;
  latency_ms?: number;
  adaptations?: string[];
}

export interface ChannelModels {
  fetched_at?: string;
  items: ChannelModelItem[];
}

export interface ChannelParams {
  temperature: number;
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

export const LOCAL_ROUTE_ID = "local";
