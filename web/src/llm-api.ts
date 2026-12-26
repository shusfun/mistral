// 渠道、缓存与客户端授权接口的有类型客户端（contract.md 第 1.4、2、3.3 节）。
import { api } from "./api";
import type {
  CacheClearTarget,
  CacheStatsResponse,
  ChannelDraft,
  ChannelModels,
  ChannelModelsResponse,
  ChannelProbeDraft,
  ChannelProbeOverrides,
  ChannelView,
  ChannelsResponse,
  ChannelTestResult,
} from "./llm-types";

export const llmApi = {
  listChannels: (options?: { signal?: AbortSignal; silent?: boolean }) =>
    api<ChannelsResponse>("/api/v1/channels", undefined, options),

  saveChannel: (channel: ChannelDraft) => {
    const body: Record<string, unknown> = { ...channel };
    // 留空表示沿用原值：不发 api_key 字段；null 表示清除。
    if (channel.api_key === undefined || channel.api_key === "") delete body.api_key;
    return api<{ ok: boolean; channel: ChannelView; route_order?: string[] }>(
      "/api/v1/channels/save",
      { channel: body },
    );
  },

  deleteChannel: (id: string) =>
    api<{ ok: boolean; route_order?: string[] }>("/api/v1/channels/delete", { id }),

  setOrder: (route_order: string[], cold_start_fastlane?: boolean) =>
    api<{ ok: boolean; route_order: string[] }>("/api/v1/channels/order", {
      route_order,
      ...(cold_start_fastlane === undefined ? {} : { cold_start_fastlane }),
    }),

  /** C2：不带 overrides 时写回渠道并返回 channel；带 overrides 时仅探测不落盘。 */
  fetchModels: (id: string, overrides?: ChannelProbeOverrides, options?: { signal?: AbortSignal }) =>
    api<ChannelModelsResponse>(
      "/api/v1/channels/models",
      overrides ? { id, ...overrides } : { id },
      options,
    ),

  /** C2：不带 overrides 时写回该模型测试结果；带 overrides 时仅探测不落盘。 */
  testChannel: (
    id: string,
    model?: string,
    overrides?: ChannelProbeOverrides,
    options?: { signal?: AbortSignal },
  ) =>
    api<ChannelTestResult>(
      "/api/v1/channels/test",
      { id, ...(model ? { model } : {}), ...(overrides || {}) },
      options,
    ),

  /** 草稿拉取：不带 id，直接用填写中的地址和 Key 请求上游。 */
  fetchDraftModels: (draft: ChannelProbeDraft, options?: { signal?: AbortSignal }) =>
    api<{ ok: boolean; models: ChannelModels }>("/api/v1/channels/models", draft, options),

  /** 草稿测试：不带 id，不落盘；探测到的协议随结果返回。 */
  testDraft: (draft: ChannelProbeDraft, options?: { signal?: AbortSignal }) =>
    api<ChannelTestResult>("/api/v1/channels/test", draft, options),

  cacheStats: (options?: { signal?: AbortSignal; silent?: boolean }) =>
    api<CacheStatsResponse>("/api/v1/cache/stats", undefined, options),

  clearCache: (target: CacheClearTarget) =>
    api<{ ok: boolean; cleared?: number; vacuumed?: boolean }>("/api/v1/cache/clear", target),

  setCacheFallback: (enabled: boolean) =>
    api("/api/v1/settings", { cache_fallback_any: enabled }),
};

const PROTOCOL_LABEL: Record<string, string> = {
  auto: "auto",
  openai_chat: "OpenAI Chat",
  openai_responses: "OpenAI Responses",
  anthropic: "Anthropic",
  gemini: "Gemini",
};

export function protocolLabel(p?: string): string {
  return p ? PROTOCOL_LABEL[p] || p : "";
}

/** 渠道当前生效的协议：显式选了就用它；auto 时取当前模型的探测结果。 */
export function effectiveProtocol(ch: ChannelView): { protocol?: string; detected: boolean } {
  if (ch.kind === "deepl") return { protocol: "deepl", detected: false };
  if (ch.protocol && ch.protocol !== "auto") return { protocol: ch.protocol, detected: false };
  const d = ch.model ? ch.detected?.[ch.model] : undefined;
  return { protocol: d, detected: Boolean(d) };
}

export function relativeTime(iso: string | null | undefined, en: boolean, now = Date.now()): string {
  if (!iso) return en ? "Never" : "从未";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return en ? "Unknown" : "未知";
  const s = Math.round((now - t) / 1000);
  if (s < 45) return en ? "Just now" : "刚刚";
  const m = Math.round(s / 60);
  if (m < 60) return en ? `${m} min ago` : `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 24) return en ? `${h} h ago` : `${h} 小时前`;
  const d = Math.round(h / 24);
  if (d < 30) return en ? `${d} d ago` : `${d} 天前`;
  return new Date(t).toLocaleDateString(en ? "en-US" : "zh-CN");
}

export function countdown(untilIso: string | undefined, now = Date.now()): string {
  if (!untilIso) return "";
  const left = Math.max(0, Math.ceil((Date.parse(untilIso) - now) / 1000));
  if (left >= 60) return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  return `${left}s`;
}

export function hitRate(hits: number, misses: number): number | null {
  const total = hits + misses;
  return total > 0 ? hits / total : null;
}

export function formatPercent(ratio: number | null, en: boolean): string {
  if (ratio === null) return en ? "No lookups" : "暂无查询";
  return `${(ratio * 100).toFixed(ratio >= 0.995 || ratio === 0 ? 0 : 1)}%`;
}

export function formatCount(n: number, en: boolean): string {
  return n.toLocaleString(en ? "en-US" : "zh-CN");
}
