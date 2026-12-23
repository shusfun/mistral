// 开发服务器的假数据层：拦截新接口（渠道、缓存统计、客户端授权），其余请求原样转给隔离的 mistral 实例。
// 只在 `vite`（serve）时由 vite.config.ts 动态加载；`vite build` 不会解析到这里。
//
// 切换场景：GET /__mock/scenario?name=<mixed|allok|empty|full|pairing|loading>
// 查看场景：GET /__mock
// 关掉整个假数据层：MISTRAL_MOCK=off npx vite
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import type { ChannelDraft, ChannelView, ResolvedProtocol } from "../src/llm-types";
import {
  SCENARIOS,
  channelView,
  createState,
  healthView,
  type MockState,
  type ScenarioName,
} from "./fixtures";

type Req = IncomingMessage & { url?: string };

const FORWARD_HEADERS = ["cookie", "authorization", "x-mistral-ui", "traceparent", "content-type", "accept"];

function send(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function fail(res: ServerResponse, status: number, code: string, detail?: string) {
  send(res, status, { error: { code, detail } });
}

async function readBody(req: Req): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function parseJSON<T>(buf: Buffer): T | null {
  if (!buf.length) return {} as T;
  try {
    return JSON.parse(buf.toString("utf8")) as T;
  } catch {
    return null;
  }
}

function upstreamHeaders(req: Req): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FORWARD_HEADERS) {
    const v = req.headers[name];
    if (typeof v === "string") out[name] = v;
  }
  return out;
}

async function forwardJSON(backend: string, req: Req, body?: Buffer) {
  const resp = await fetch(backend + req.url, {
    method: req.method,
    headers: upstreamHeaders(req),
    body: body && body.length ? body : undefined,
  });
  const text = await resp.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { resp, text, json };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function guessProtocol(model: string): ResolvedProtocol {
  if (model.startsWith("claude")) return "anthropic";
  if (model.startsWith("gemini") || model.includes("/gemini")) return "gemini";
  return "openai_chat";
}

function randomId() {
  return "ch_" + Math.random().toString(36).slice(2, 10).padEnd(8, "0");
}

export function devMockPlugin({ backend }: { backend: string }): Plugin {
  let state: MockState = createState("mixed");

  const c3HealthView = () => {
    // 按 C3 契约归一化健康视图：冷却到期转 half_open，无 Key 云端渠道标 failed + cloud_key_required，
    // 渠道不在 route_order 或停用标 disabled。
    const raw = healthView(state);
    const now = Date.now();
    const health: Record<string, any> = { ...raw };
    for (const ch of state.channels) {
      if (!ch.enabled || !state.routeOrder.includes(ch.id)) {
        health[ch.id] = { state: "disabled" };
        continue;
      }
      if (!ch.has_key) {
        health[ch.id] = {
          state: "failed",
          last_error: ch.kind === "deepl" ? "deepl_key_required" : "cloud_key_required",
        };
        continue;
      }
      const prev = state.health[ch.id];
      if (prev?.state === "cooldown" && prev.until && Date.parse(prev.until) <= now) {
        health[ch.id] = {
          state: "half_open",
          last_error: "cloud_rate_limited",
          last_error_detail: prev.last_error_detail || "429 Too Many Requests",
        };
      } else if (prev?.state === "cooldown" && prev.until) {
        health[ch.id] = {
          state: "cooldown",
          until: prev.until,
          last_error: "cloud_rate_limited",
          last_error_detail: prev.last_error_detail || "429 Too Many Requests",
        };
      } else if (prev?.state === "failed") {
        health[ch.id] = {
          state: "failed",
          last_error: ch.kind === "deepl" ? "deepl_auth_rejected" : "cloud_auth_rejected",
          last_error_detail: prev.last_error_detail || "HTTP 403 Invalid API key",
        };
      } else if (prev?.state === "half_open") {
        health[ch.id] = {
          state: "half_open",
          last_error: prev.last_error || "cloud_rate_limited",
          last_error_detail: prev.last_error_detail,
        };
      }
    }
    return health;
  };

  const overrides = () => ({
    channels: state.channels.map(channelView),
    route_order: [...state.routeOrder],
    cold_start_fastlane: state.coldStartFastlane,
    cache_fallback_any: state.cacheFallbackAny,
    route_health: c3HealthView(),
  });

  const extensionOverride = (real: any) => ({
    ...(real || {}),
    paired: state.grants.length > 0,
    connected_recent: state.grants.some((g) => g.connected_recent),
    grants: state.grants,
    pending_pairings: state.pairings,
  });

  const listView = () => ({
    channels: state.channels.map(channelView),
    route_order: [...state.routeOrder],
    cold_start_fastlane: state.coldStartFastlane,
    cache_fallback_any: state.cacheFallbackAny,
    health: c3HealthView(),
  });

  async function handle(req: Req, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url || "/", "http://mock.local");
    const path = url.pathname;
    const method = req.method || "GET";

    if (path === "/__mock") {
      send(res, 200, { current: state.scenario, scenarios: SCENARIOS });
      return true;
    }
    if (path === "/__mock/scenario") {
      const name = url.searchParams.get("name") as string | null;
      if (name === "halfopen") {
        state = createState("mixed");
        state.health.ch_openrtr2 = {
          state: "half_open",
          last_error: "cloud_rate_limited",
          last_error_detail: "429 Too Many Requests (cooldown elapsed)",
        };
        send(res, 200, { ok: true, current: "halfopen" });
        return true;
      }
      if (!name || !(name in SCENARIOS)) {
        fail(res, 400, "unknown_scenario");
        return true;
      }
      state = createState(name as ScenarioName);
      send(res, 200, { ok: true, current: name });
      return true;
    }

    if (path === "/api/v1/status" && method === "GET") {
      const { resp, json, text } = await forwardJSON(backend, req);
      if (!resp.ok || !json) {
        res.statusCode = resp.status;
        res.setHeader("Content-Type", "application/json");
        res.end(text);
        return true;
      }
      send(res, 200, { ...json, ...overrides(), extension: extensionOverride(json.extension) });
      return true;
    }

    if (path === "/api/v1/events" && method === "GET") {
      const abort = new AbortController();
      res.on("close", () => abort.abort());
      const upstream = await fetch(backend + req.url, { headers: upstreamHeaders(req), signal: abort.signal });
      if (!upstream.ok || !upstream.body) {
        res.statusCode = upstream.status;
        res.end(await upstream.text());
        return true;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
          const eventLine = frame.split("\n").find((l) => l.startsWith("event: "));
          if (!dataLine) continue;
          let payload: any;
          try {
            payload = JSON.parse(dataLine.slice(6));
          } catch {
            continue;
          }
          const merged = { ...payload, ...overrides(), extension: extensionOverride(payload.extension) };
          res.write(`${eventLine || "event: status"}\ndata: ${JSON.stringify(merged)}\n\n`);
        }
      }
      res.end();
      return true;
    }

    const isMockRoute =
      path.startsWith("/api/v1/channels") ||
      path.startsWith("/api/v1/cache/stats") ||
      path.startsWith("/api/v1/cache/clear");
    if (isMockRoute && state.delayMs) {
      await Promise.race([sleep(state.delayMs), new Promise((r) => res.on("close", r))]);
      if (res.writableEnded || res.destroyed) return true;
    }

    if (path === "/api/v1/channels" && method === "GET") {
      send(res, 200, listView());
      return true;
    }

    if (path === "/api/v1/channels/save" && method === "POST") {
      const body = parseJSON<{ channel?: ChannelDraft }>(await readBody(req));
      const draft = body?.channel;
      if (!draft) return fail(res, 400, "invalid_json"), true;
      if (draft.kind !== "llm" && draft.kind !== "deepl") return fail(res, 400, "invalid_channel_kind"), true;
      let base = (draft.base_url || "").trim().replace(/\/+$/, "");
      base = base.replace(/\/(v1beta|v1)(\/(chat\/completions|responses|messages))?$/, "").replace(/\/(chat\/completions|responses|messages)$/, "");
      if (!/^https:\/\//.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(base)) {
        return fail(res, 400, "invalid_endpoint"), true;
      }
      if (draft.kind === "llm" && !draft.model?.trim()) return fail(res, 400, "model_required"), true;
      const existing = draft.id ? state.channels.find((c) => c.id === draft.id) : undefined;
      if (draft.id && !existing) return fail(res, 404, "channel_not_found"), true;
      const next: ChannelView = {
        id: existing?.id || randomId(),
        label: draft.label?.trim() || new URL(base).host,
        kind: draft.kind,
        protocol: draft.kind === "llm" ? draft.protocol || "auto" : undefined,
        base_url: base,
        has_key: draft.api_key === null ? false : draft.api_key ? true : existing?.has_key ?? false,
        model: draft.kind === "llm" ? draft.model.trim() : undefined,
        enabled: draft.enabled,
        detected: existing?.detected,
        models: existing?.models,
        params: draft.params || existing?.params || { temperature: 0, max_tokens: 0, disable_thinking: true },
      };
      if (existing) {
        Object.assign(existing, next);
        if (next.enabled && state.health[next.id]?.state === "failed") state.health[next.id] = { state: "ok" };
      } else {
        state.channels.push(next);
        state.routeOrder.push(next.id);
        state.health[next.id] = { state: "ok" };
      }
      send(res, 200, { ok: true, channel: channelView(existing || next), route_order: state.routeOrder });
      return true;
    }

    if (path === "/api/v1/channels/delete" && method === "POST") {
      const body = parseJSON<{ id?: string }>(await readBody(req));
      const idx = state.channels.findIndex((c) => c.id === body?.id);
      if (idx < 0) return fail(res, 404, "channel_not_found"), true;
      state.channels.splice(idx, 1);
      state.routeOrder = state.routeOrder.filter((id) => id !== body?.id);
      send(res, 200, { ok: true, route_order: state.routeOrder });
      return true;
    }

    if (path === "/api/v1/channels/order" && method === "POST") {
      const body = parseJSON<{ route_order?: string[]; cold_start_fastlane?: boolean }>(await readBody(req));
      const order = body?.route_order;
      if (!Array.isArray(order)) return fail(res, 400, "invalid_route_order"), true;
      const valid = new Set(["local", ...state.channels.map((c) => c.id)]);
      if (new Set(order).size !== order.length || order.some((id) => !valid.has(id))) {
        return fail(res, 400, "invalid_route_order"), true;
      }
      state.routeOrder = [...order];
      if (typeof body?.cold_start_fastlane === "boolean") state.coldStartFastlane = body.cold_start_fastlane;
      send(res, 200, { ok: true, route_order: state.routeOrder, cold_start_fastlane: state.coldStartFastlane });
      return true;
    }

    if (path === "/api/v1/channels/models" && method === "POST") {
      const body = parseJSON<{ id?: string; kind?: string; protocol?: string; base_url?: string; api_key?: string }>(await readBody(req));
      if (!body?.id && body?.kind) {
        // C2 ① 草稿拉取：不带 id，不建渠道，只回模型列表。
        await sleep(700);
        if (!body.api_key?.trim()) return fail(res, 400, "cloud_key_required"), true;
        if (body.kind !== "llm") return fail(res, 400, "models_not_supported"), true;
        if (body.base_url?.includes("fail-models")) {
          return fail(res, 502, "http_502", "GET https://fail-models.example.com/v1/models -> 502 Bad Gateway"), true;
        }
        if (body.api_key?.includes("bad-key")) {
          return fail(res, 502, "cloud_auth_rejected", "HTTP 401 Invalid API key"), true;
        }
        const ids = ["claude-haiku-5-5", "claude-sonnet-5-5", "gpt-5.4-mini", "gemini-3-flash"];
        send(res, 200, { ok: true, models: { fetched_at: new Date().toISOString(), items: ids.map((id) => ({ id, status: "untested" })) } });
        return true;
      }
      const ch = state.channels.find((c) => c.id === body?.id);
      if (!ch) return fail(res, 404, "channel_not_found"), true;
      const hasOverride =
        body?.base_url !== undefined ||
        body?.protocol !== undefined ||
        body?.api_key !== undefined ||
        body?.kind !== undefined;
      await sleep(700);
      const effectiveKind = body?.kind || ch.kind;
      const effectiveHasKey = Boolean(body?.api_key?.trim()) || ch.has_key;
      if (!effectiveHasKey) {
        return fail(res, 400, effectiveKind === "deepl" ? "deepl_key_required" : "cloud_key_required"), true;
      }
      if (effectiveKind !== "llm") return fail(res, 400, "models_not_supported"), true;
      if (!hasOverride && state.modelFetchFails.has(ch.id)) {
        return fail(res, 502, "models_fetch_failed", "GET https://openrouter.ai/api/v1/models → 502 Bad Gateway"), true;
      }
      const fetched = ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "gpt-5.4-mini", "gpt-5.4", "gemini-3-flash", "deepseek-v4"];
      if (hasOverride) {
        // C2 ③ 带覆盖字段：一律不落盘，不带 channel 视图。
        send(res, 200, {
          ok: true,
          models: { fetched_at: new Date().toISOString(), items: fetched.map((id) => ({ id, status: "untested" as const })) },
        });
        return true;
      }
      // C2 ② 无覆盖字段：写回渠道并返回 channel。
      const known = new Map((ch.models?.items || []).map((m) => [m.id, m]));
      ch.models = {
        fetched_at: new Date().toISOString(),
        items: fetched.map((id) => known.get(id) || { id, status: "untested" as const }),
      };
      send(res, 200, { ok: true, models: ch.models, channel: channelView(ch) });
      return true;
    }

    if (path === "/api/v1/channels/test" && method === "POST") {
      const body = parseJSON<{ id?: string; model?: string; kind?: string; protocol?: string; base_url?: string; api_key?: string }>(await readBody(req));
      if (!body?.id && body?.kind) {
        // C2 ① 草稿测试：不落盘，只回结果。
        await sleep(600);
        if (!body.api_key?.trim()) {
          return fail(res, 400, body.kind === "deepl" ? "deepl_key_required" : "cloud_key_required"), true;
        }
        if (body.api_key?.includes("bad-key")) {
          send(res, 200, {
            ok: false,
            latency_ms: 210,
            error: body.kind === "deepl" ? "deepl_auth_rejected" : "cloud_auth_rejected",
            detail: "HTTP 401 Invalid API key",
          });
          return true;
        }
        const protocol = body.kind === "deepl" ? undefined : body.protocol && body.protocol !== "auto" ? body.protocol : guessProtocol(body.model || "");
        send(res, 200, { ok: true, protocol, latency_ms: 612, sample: "你好，世界。" });
        return true;
      }
      const ch = state.channels.find((c) => c.id === body?.id);
      if (!ch) return fail(res, 404, "channel_not_found"), true;
      const hasOverride =
        body?.base_url !== undefined ||
        body?.protocol !== undefined ||
        body?.api_key !== undefined ||
        body?.kind !== undefined;
      const effectiveKind = body?.kind || ch.kind;
      const effectiveProtocol = body?.protocol || ch.protocol;
      const effectiveHasKey = Boolean(body?.api_key?.trim()) || ch.has_key;
      const model = body?.model || ch.model || "";
      const latency = 380 + Math.round(Math.random() * 600);
      await sleep(Math.min(latency, 900));
      if (hasOverride) {
        // C2 ③ 带覆盖字段：一律不落盘、不改熔断、不写探测结果。
        if (!effectiveHasKey) {
          send(res, 200, { ok: false, latency_ms: latency, error: effectiveKind === "deepl" ? "deepl_key_required" : "cloud_key_required" });
          return true;
        }
        const protocol =
          effectiveKind === "deepl"
            ? undefined
            : effectiveProtocol && effectiveProtocol !== "auto"
              ? effectiveProtocol
              : guessProtocol(model);
        send(res, 200, { ok: true, protocol, latency_ms: latency, sample: "你好，世界。" });
        return true;
      }
      // C2 ② 无覆盖字段：写回测试结果与探测协议。
      const items = ch.models?.items || [];
      const item = items.find((m) => m.id === model);
      const authFailed = state.health[ch.id]?.state === "failed" && ch.has_key;
      const keyMissing = !ch.has_key;
      const failed = keyMissing || authFailed || item?.status === "failed";
      const error = keyMissing
        ? ch.kind === "deepl"
          ? "deepl_key_required"
          : "cloud_key_required"
        : authFailed
          ? ch.kind === "deepl"
            ? "deepl_auth_rejected"
            : "cloud_auth_rejected"
          : item?.error || "http_404";
      const detail = failed && !keyMissing ? (authFailed ? "HTTP 403 Invalid API key" : "model_not_found") : undefined;
      const protocol = ch.kind === "deepl" ? undefined : ch.protocol && ch.protocol !== "auto" ? ch.protocol : guessProtocol(model);
      if (!failed && protocol && model) ch.detected = { ...(ch.detected || {}), [model]: protocol };
      if (item) {
        item.status = failed ? "failed" : "ok";
        item.error = failed ? error : undefined;
        item.tested_at = new Date().toISOString();
        item.latency_ms = failed ? undefined : latency;
      }
      if (!failed && model === ch.model && state.health[ch.id]?.state === "half_open") {
        state.health[ch.id] = { state: "ok" };
      }
      send(
        res,
        200,
        failed
          ? { ok: false, latency_ms: latency, error, detail, channel: channelView(ch) }
          : { ok: true, protocol, latency_ms: latency, sample: "你好，世界。", channel: channelView(ch) },
      );
      return true;
    }

    if (path === "/api/v1/cache/stats" && method === "GET") {
      send(res, 200, state.cache);
      return true;
    }

    if (path === "/api/v1/cache/clear" && method === "POST") {
      const body = parseJSON<{ scope?: string; route_id?: string; model?: string; all?: boolean }>(await readBody(req));
      if (!body) return fail(res, 400, "invalid_json"), true;
      const keys = ["scope", "route_id", "model", "all"].filter((k) => (body as any)[k] !== undefined && (body as any)[k] !== "");
      if (keys.length !== 1) return fail(res, 400, "invalid_clear_target"), true;
      await sleep(400);
      const before = state.cache.scopes.length;
      state.cache.scopes = body.all
        ? []
        : state.cache.scopes.filter((s) =>
            body.scope ? s.scope !== body.scope : body.route_id ? s.route_id !== body.route_id : s.model !== body.model);
      state.cache.used_bytes = state.cache.scopes.reduce((sum, s) => sum + s.bytes, 0);
      send(res, 200, { ok: true, cleared: before - state.cache.scopes.length, vacuumed: !!body.all });
      return true;
    }

    if (path === "/api/v1/settings" && method === "POST") {
      const raw = await readBody(req);
      const body = parseJSON<Record<string, unknown>>(raw);
      if (body && typeof body.cache_fallback_any === "boolean") {
        state.cacheFallbackAny = body.cache_fallback_any;
        delete body.cache_fallback_any;
        if (!Object.keys(body).length) {
          send(res, 200, { ok: true });
          return true;
        }
      }
      const { resp, text } = await forwardJSON(backend, req, body ? Buffer.from(JSON.stringify(body)) : raw);
      res.statusCode = resp.status;
      res.setHeader("Content-Type", "application/json");
      res.end(text);
      return true;
    }

    const pairMatch = /^\/api\/v1\/extension\/pair\/(approve|reject|revoke)$/.exec(path);
    if (pairMatch && method === "POST") {
      const raw = await readBody(req);
      const body = parseJSON<{ request_id?: string; id?: string }>(raw);
      const ticket = state.pairings.find((p) => p.request_id === body?.request_id);
      const grant = state.grants.find((g) => g.id === body?.id);
      if (pairMatch[1] === "revoke" && grant) {
        state.grants = state.grants.filter((g) => g !== grant);
        send(res, 200, { ok: true });
        return true;
      }
      if (ticket && pairMatch[1] !== "revoke") {
        state.pairings = state.pairings.filter((p) => p !== ticket);
        if (pairMatch[1] === "approve") {
          state.grants.push({
            id: "g" + Date.now(),
            client_type: ticket.client_type,
            client_id: ticket.client_id,
            label: ticket.client_label,
            version: ticket.version,
            created_at: new Date().toISOString(),
            connected_recent: true,
            last_seen_at: new Date().toISOString(),
            reported_version: ticket.version,
          });
        }
        send(res, 200, { ok: true });
        return true;
      }
      const { resp, text } = await forwardJSON(backend, req, raw);
      res.statusCode = resp.status;
      res.setHeader("Content-Type", "application/json");
      res.end(text);
      return true;
    }

    return false;
  }

  return {
    name: "mistral-dev-mock",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        handle(req as Req, res).then(
          (handled) => {
            if (!handled) next();
          },
          (err) => {
            if (!res.headersSent) fail(res, 502, "mock_upstream_failed", String(err?.message || err));
            else res.end();
          },
        );
      });
    },
  };
}
