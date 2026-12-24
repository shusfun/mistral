// 开发模式假数据：覆盖渠道路由、缓存统计与客户端授权的全部关键状态。
// 只被 dev-mock/plugin.ts 引用，生产构建不会打包。
import type {
  CacheStatsResponse,
  ChannelView,
  ClientGrantItem,
  ClientPairingTicket,
  RouteHealth,
} from "../src/llm-types";

export const SCENARIOS = {
  mixed: "混合：冷却、失败、无 Key、停用、拉不到模型、多客户端在线与离线",
  allok: "全部正常",
  empty: "空：只有本地模型，缓存为空，没有客户端",
  full: "缓存接近预算上限",
  pairing: "有待审批的配对请求",
  loading: "接口延迟 6 秒返回（看骨架屏）",
} as const;

export type ScenarioName = keyof typeof SCENARIOS;

export interface MockState {
  scenario: ScenarioName;
  channels: (ChannelView & { _key?: string })[];
  routeOrder: string[];
  coldStartFastlane: boolean;
  cacheFallbackAny: boolean;
  health: Record<string, RouteHealth>;
  cache: CacheStatsResponse;
  grants: ClientGrantItem[];
  pairings: ClientPairingTicket[];
  /** 这些渠道拉模型列表时失败。 */
  modelFetchFails: Set<string>;
  delayMs: number;
}

const MB = 1024 * 1024;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const params = { temperature: 0, temperature_set: false, max_tokens: 0, disable_thinking: true };

function baseChannels(): MockState["channels"] {
  return [
    {
      id: "ch_sub2api1",
      label: "Sub2API",
      kind: "llm",
      protocol: "auto",
      base_url: "https://gateway.example.com",
      has_key: true,
      model: "claude-haiku-5-5",
      enabled: true,
      detected: { "claude-haiku-5-5": "anthropic", "gpt-5.4-mini": "openai_chat" },
      models: {
        fetched_at: iso(-3 * 3600_000),
        items: [
          {
            id: "claude-haiku-5-5",
            label: "Claude Haiku 5.5",
            status: "ok",
            tested_at: iso(-3600_000),
            adaptations: ["omit_temperature"],
          },
          { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", status: "ok", tested_at: iso(-3500_000) },
          { id: "forbidden-model", label: "Forbidden Model (502)", status: "untested" },
          { id: "quota-model", label: "Quota Exhausted Model", status: "untested" },
          { id: "param-fail-model", label: "Param Unsupported Model", status: "untested" },
          { id: "rate-limit-model", label: "Rate Limit Model (429)", status: "untested" },
          { id: "gpt-5.4-mini", status: "untested" },
          { id: "gpt-5.4", status: "untested" },
          { id: "gemini-3-flash", status: "failed", error: "http_404", tested_at: iso(-3400_000) },
          { id: "deepseek-v4", status: "untested" },
        ],
      },
      params: { ...params },
    },
    {
      id: "ch_openrtr2",
      label: "OpenRouter",
      kind: "llm",
      protocol: "openai_chat",
      base_url: "https://gateway.example.com",
      has_key: true,
      model: "google/gemini-3-flash",
      enabled: true,
      params: { ...params },
    },
    {
      id: "ch_deepl003",
      label: "DeepL Free",
      kind: "deepl",
      base_url: "https://api-free.deepl.com",
      has_key: true,
      enabled: true,
      params: { ...params },
    },
    {
      id: "ch_gemini04",
      label: "Gemini 直连",
      kind: "llm",
      protocol: "gemini",
      base_url: "https://gemini.example.com",
      has_key: false,
      model: "gemini-3-flash",
      enabled: false,
      params: { ...params },
    },
  ];
}

function baseCache(usedRatio: number): CacheStatsResponse {
  const budget = 256 * MB;
  const scopes = [
    { scope: "local:HY-MT1.5-1.8B-Q4_K_M.gguf:p1", route_id: "local", model: "HY-MT1.5-1.8B-Q4_K_M.gguf", entries: 18234, bytes: 41.2 * MB, hits: 9210, misses: 2210 },
    { scope: "cloud:ch_sub2api1:claude-haiku-5-5:p1", route_id: "ch_sub2api1", model: "claude-haiku-5-5", entries: 6120, bytes: 14.8 * MB, hits: 3021, misses: 640 },
    { scope: "cloud:ch_sub2api1:claude-sonnet-5-5:p1", route_id: "ch_sub2api1", model: "claude-sonnet-5-5", entries: 820, bytes: 2.1 * MB, hits: 0, misses: 0 },
    { scope: "cloud:ch_openrtr2:google/gemini-3-flash:p1", route_id: "ch_openrtr2", model: "google/gemini-3-flash", entries: 1302, bytes: 3.4 * MB, hits: 188, misses: 401 },
    { scope: "deepl:ch_deepl003::p1", route_id: "ch_deepl003", entries: 96, bytes: 0.2 * MB, hits: 12, misses: 31 },
    { scope: "cloud:api.example.com:gpt-4o-mini:p1", entries: 402, bytes: 1.1 * MB, hits: 0, misses: 0 },
  ];
  const natural = scopes.reduce((s, x) => s + x.bytes, 0);
  const scale = usedRatio > 0 ? (budget * usedRatio) / natural : 1;
  for (const s of scopes) {
    s.bytes = Math.round(s.bytes * scale);
    s.entries = Math.round(s.entries * scale);
  }
  return {
    budget_bytes: budget,
    used_bytes: scopes.reduce((s, x) => s + x.bytes, 0),
    scopes,
    since: iso(-5 * 3600_000 - 12 * 60_000),
  };
}

function baseGrants(): ClientGrantItem[] {
  return [
    { id: "g1", client_type: "browser_extension", client_id: "kfbnmhcpgdjoeplhinmkkdgaebmjklip", label: "Chrome · 轻译", version: "0.2.0", created_at: iso(-40 * 86400_000), connected_recent: true, last_seen_at: iso(-20_000), reported_version: "0.2.0" },
    { id: "g2", client_type: "browser_extension", client_id: "abcdefghijklmnopabcdefghijklmnop", label: "Edge · 轻译", version: "0.1.9", created_at: iso(-90 * 86400_000), connected_recent: false, last_seen_at: iso(-3 * 86400_000 - 4 * 3600_000), reported_version: "0.1.9" },
    { id: "g3", client_type: "t3_powertools", client_id: "t3pt-7f2c9a41d0e8", label: "T3 PowerTools", version: "1.4.2", created_at: iso(-2 * 86400_000), connected_recent: true, last_seen_at: iso(-8_000), reported_version: "1.4.2" },
    { id: "g4", client_type: "t3_powertools", client_id: "t3pt-b9d01c3e55aa", label: "T3 PowerTools（笔记本）", version: "1.3.0", created_at: iso(-12 * 86400_000), connected_recent: false, last_seen_at: null },
  ];
}

export function createState(scenario: ScenarioName): MockState {
  const channels = baseChannels();
  const state: MockState = {
    scenario,
    channels,
    routeOrder: ["local", ...channels.map((c) => c.id)],
    coldStartFastlane: true,
    cacheFallbackAny: true,
    health: {
      local: { state: "ok" },
      ch_sub2api1: { state: "ok" },
      ch_openrtr2: {
        state: "cooldown",
        until: iso(47_000),
        last_error: "cloud_rate_limited",
        last_error_detail: "Rate limit exceeded",
      },
      ch_deepl003: {
        state: "failed",
        last_error: "deepl_auth_rejected",
        last_error_detail: "Wrong endpoint or invalid API key",
      },
      ch_gemini04: { state: "disabled" },
    },
    cache: baseCache(0),
    grants: baseGrants(),
    pairings: [],
    modelFetchFails: new Set(["ch_openrtr2"]),
    delayMs: 0,
  };

  switch (scenario) {
    case "allok":
      for (const c of channels) {
        c.enabled = true;
        c.has_key = true;
        state.health[c.id] = { state: "ok" };
      }
      state.modelFetchFails.clear();
      break;
    case "empty":
      state.channels = [];
      state.routeOrder = ["local"];
      state.health = { local: { state: "ok" } };
      state.cache = { budget_bytes: 256 * MB, used_bytes: 0, scopes: [], since: iso(-60_000) };
      state.grants = [];
      break;
    case "full":
      state.cache = baseCache(0.962);
      break;
    case "pairing":
      state.pairings = [
        { request_id: "req_t3pt_01", code: "482913", client_type: "t3_powertools", client_id: "t3pt-0c1d2e3f4a5b", client_label: "T3 PowerTools", version: "1.4.2", status: "pending", created_at: iso(-4_000), expires_at: iso(116_000) },
      ];
      break;
    case "loading":
      // 足够拍到骨架屏，又不会长期占住浏览器的同主机连接。
      state.delayMs = 6_000;
      break;
  }
  return state;
}

export function healthView(state: MockState): Record<string, RouteHealth> {
  const out: Record<string, RouteHealth> = {};
  const now = Date.now();
  for (const id of state.routeOrder) {
    const ch = state.channels.find((c) => c.id === id);
    if (ch && !ch.enabled) {
      out[id] = { state: "disabled" };
      continue;
    }
    const h = state.health[id] || { state: "ok" };
    if (h.state === "cooldown" && h.until && Date.parse(h.until) <= now) {
      out[id] = { state: "ok" };
    } else if (h.state === "disabled") {
      out[id] = { state: "ok" };
    } else {
      out[id] = h;
    }
  }
  return out;
}

export function channelView(ch: MockState["channels"][number]): ChannelView {
  const { _key, ...view } = ch;
  void _key;
  return view;
}
