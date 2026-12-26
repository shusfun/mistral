import { traceparent } from "./trace";
import type { Trace } from "./types";
import {
  DEFAULT_TRANSLATION_LIMITS,
  normalizeLimits,
  type TranslationLimits,
} from "./segments";

// Client API this extension speaks; the manager advertises its own range (contract v1 §2).
export const CLIENT_API_VERSION = 1;
export const MIN_MANAGER_API_VERSION = 1;

export const LOOKUP_TIMEOUT_MS = 8_000;
export const STREAM_CONNECT_TIMEOUT_MS = 15_000;
export const STREAM_IDLE_TIMEOUT_MS = 60_000;

// Legal management console routes mirrored from web/src/App.tsx (contract C7).
export const ALLOWED_MANAGER_ROUTES = new Set<string>([
  "overview",
  "translate",
  "instances",
  "models",
  "channels",
  "cache",
  "device",
  "connection",
  "activity",
  "updates",
]);

export function sanitizeManagerRoute(raw?: string | null): string {
  const cleaned = String(raw || "")
    .trim()
    .replace(/^#/, "")
    .split("?")[0]
    .split("/")[0]
    .trim();
  return ALLOWED_MANAGER_ROUTES.has(cleaned) ? cleaned : "";
}

export interface ManagerHealth {
  reachable: boolean;
  ok: boolean;
  version?: string;
  extensionVersion?: string;
  instance?: string;
  apiVersion?: number;
  minClientApiVersion?: number;
}

export type ManagerRouteState =
  | "ok"
  | "cooldown"
  | "half_open"
  | "failed"
  | "disabled";

export interface ManagerRoute {
  id: string;
  label: string;
  kind: "local" | "llm" | "deepl" | string;
  model: string;
  state: ManagerRouteState | string;
  until?: string;
  last_error?: string;
  last_error_detail?: string;
}

export interface ManagerHeartbeat {
  ok: boolean;
  manager_version: string;
  extension_version: string;
  api_version?: number;
  min_client_api_version?: number;
  routing: string;
  default_target_lang: string;
  cloud_configured: boolean;
  routes?: ManagerRoute[];
}

export interface ManagerCapabilities {
  limits: TranslationLimits;
  ok?: boolean;
}

export type ApiCompatibility =
  | { compatible: true }
  | { compatible: false; reason: "manager_too_old" | "extension_too_old" };

export function checkApiCompatibility(
  apiVersion: unknown,
  minClientApiVersion: unknown,
): ApiCompatibility {
  const api = Number.isInteger(apiVersion) ? (apiVersion as number) : 0;
  if (api < MIN_MANAGER_API_VERSION) {
    return { compatible: false, reason: "manager_too_old" };
  }
  const minClient = Number.isInteger(minClientApiVersion)
    ? (minClientApiVersion as number)
    : 0;
  if (CLIENT_API_VERSION < minClient) {
    return { compatible: false, reason: "extension_too_old" };
  }
  return { compatible: true };
}

export function normalizeRoutes(raw: unknown): ManagerRoute[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (r): r is Record<string, unknown> =>
        !!r && typeof r === "object" && typeof (r as any).id === "string",
    )
    .map((r) => {
      const state = typeof r.state === "string" && r.state ? r.state : "ok";
      const route: ManagerRoute = {
        id: String(r.id),
        label: typeof r.label === "string" && r.label ? r.label : String(r.id),
        kind: typeof r.kind === "string" ? r.kind : "llm",
        model: typeof r.model === "string" ? r.model : "",
        state,
      };
      if (state === "cooldown" && typeof r.until === "string" && r.until) {
        route.until = r.until;
      }
      if (typeof r.last_error === "string" && r.last_error) {
        route.last_error = r.last_error;
      }
      if (typeof r.last_error_detail === "string" && r.last_error_detail) {
        route.last_error_detail = r.last_error_detail;
      }
      return route;
    });
}

export interface PairingStartResult {
  requestId: string;
  code: string;
  status: string;
  expiresAt?: string;
}

export interface PairingPollResult {
  status: "pending" | "approved" | "rejected" | "expired";
  code?: string;
  token?: string;
  extensionVersion?: string;
  apiVersion?: number;
  expiresAt?: string;
}

export interface ManagerLookupItem {
  source: string;
  source_lang: string;
  target_lang: string;
  domain: string;
}

export interface ManagerLookupResponse {
  translations: (string | null)[];
  // Per item: "local-cache" | "cloud-cache" | "cache_fallback" | "user" | "pack:<id>" | "term" | "miss".
  sources: string[];
  hits: number;
  runtime_state: string;
  extension_version?: string;
}

export interface StreamSegmentInput {
  index: number;
  source: string;
  priority: number;
}

export type StreamEvent =
  | {
      type: "stage";
      state: string;
      stage?: string;
      elapsed_ms?: number;
      estimated_ms?: number;
    }
  | {
      type: "segment";
      index: number;
      translation?: string;
      channel?: "local" | "cloud" | "cache";
      // "local" or a channel id (contract v1 §1.2).
      route_id?: string;
      model?: string;
      // Cache provenance: "local-cache" | "cloud-cache" | "cache_fallback" | "user" | "pack:<id>" | "term".
      source_kind?: string;
      // Filled in by the background from the last heartbeat; not sent by the manager.
      route_label?: string;
      error?: string;
      fallback_reason?: string;
      retry_after_seconds?: number;
    }
  | {
      type: "done";
      completed: number;
      failed: number;
      cancelled?: boolean;
    }
  | {
      type: "cancelled";
      completed?: number;
      failed?: number;
      reason?: string;
    }
  | {
      type: "failed";
      completed?: number;
      failed?: number;
      error?: string;
    };

export interface LegacyCacheStatus {
  hasOpfsCache: boolean;
  opfsBytes: number;
  legacyStorageKeys: string[];
}

const LEGACY_STORAGE_KEYS = [
  "settings.v3",
  "usage.v1",
  "migration.legacy",
  "migration.result",
  "sync.status",
  "pack.source",
];

// Map business error codes returned by HTTP responses or NDJSON stream events (contract C1).
export function mapBusinessErrorCode(bodyCode?: string): string | undefined {
  if (!bodyCode) return undefined;
  const code = bodyCode.trim();
  if (!code) return undefined;
  if (code === "invalid_token") return "MANAGER_UNPAIRED";
  if (code === "origin_rejected") return "origin_rejected";
  if (code === "manager_updating") return "MANAGER_UPDATING";
  if (code === "cloud_not_configured" || code === "cloud_key_required") {
    return "KEY_REQUIRED";
  }
  if (code === "deepl_key_required") return "DEEPL_KEY_REQUIRED";
  if (code === "runtime_stopped") return "LOCAL_RUNTIME_STOPPED";
  if (code === "runtime_cooldown") return "LOCAL_RUNTIME_COOLDOWN";
  if (
    code === "install_engine_and_model_first" ||
    code === "model_not_installed"
  ) {
    return "LOCAL_MODEL_NOT_INSTALLED";
  }
  if (code === "INVALID_TRANSLATION") return "invalid_translation";
  return code;
}

export function mapManagerErrorCode(
  status: number,
  bodyCode?: string,
  options?: { isHeartbeat?: boolean },
): string {
  // Always prioritize explicit business error codes before HTTP status fallbacks (E-04).
  const mapped = mapBusinessErrorCode(bodyCode);
  if (mapped) return mapped;
  // Only clear pairing on explicit invalid_token or heartbeat 401; ordinary 401/403 must not wipe pairing.
  if (options?.isHeartbeat && status === 401) {
    return "MANAGER_UNPAIRED";
  }
  return `LOCAL_HTTP_${status}`;
}

function createLinkedAbortController(
  timeoutMs: number,
  externalSignal?: AbortSignal,
) {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const resetTimer = (nextMs: number) => {
    if (timer !== undefined) clearTimeout(timer);
    if (nextMs > 0 && Number.isFinite(nextMs)) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, nextMs);
    } else {
      timer = undefined;
    }
  };

  resetTimer(timeoutMs);

  return {
    controller,
    didTimeout: () => timedOut,
    resetTimer,
    cleanup: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

async function mapFetchError(
  localUrl: string,
  fetchImpl: typeof fetch,
  err: unknown,
  signal?: AbortSignal,
  timedOut = false,
): Promise<Error> {
  if (timedOut) return new Error("TIMEOUT");
  if (signal?.aborted) return new Error("CANCELLED");
  if (err instanceof Error && err.message.startsWith("MANAGER_")) return err;
  const health = await probeManagerHealth(localUrl, fetchImpl);
  if (health.reachable && !health.ok) return new Error("MANAGER_UPDATING");
  return new Error("MANAGER_OFFLINE");
}

export async function probeManagerHealth(
  localUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ManagerHealth> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2500);
  try {
    const resp = await fetchImpl(`${localUrl}/healthz`, {
      method: "GET",
      cache: "no-store",
      signal: ac.signal,
    });
    const data = await resp.json().catch(() => ({}));
    if (data?.service !== "mistral") {
      return { reachable: false, ok: false };
    }
    return {
      reachable: true,
      ok: Boolean(data.ok),
      version: data.version,
      extensionVersion: data.extension_version,
      instance: data.instance,
      apiVersion: Number.isInteger(data.api_version)
        ? data.api_version
        : undefined,
      minClientApiVersion: Number.isInteger(data.min_client_api_version)
        ? data.min_client_api_version
        : undefined,
    };
  } catch {
    return { reachable: false, ok: false };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchManagerCapabilities(
  localUrl: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 2500,
): Promise<ManagerCapabilities> {
  if (!token) return { limits: { ...DEFAULT_TRANSLATION_LIMITS }, ok: false };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(`${localUrl}/api/v1/capabilities`, {
      method: "GET",
      cache: "no-store",
      headers: { Authorization: `Bearer ${token}` },
      signal: ac.signal,
    });
    if (!resp.ok) {
      return { limits: { ...DEFAULT_TRANSLATION_LIMITS }, ok: false };
    }
    const data = await resp.json().catch(() => null);
    if (!data || typeof data !== "object") {
      return { limits: { ...DEFAULT_TRANSLATION_LIMITS }, ok: false };
    }
    // Compatible with O(1) lightweight response containing only { limits } (and optional empty features).
    return { limits: normalizeLimits((data as { limits?: unknown }).limits), ok: true };
  } catch {
    return { limits: { ...DEFAULT_TRANSLATION_LIMITS }, ok: false };
  } finally {
    clearTimeout(timer);
  }
}

export const EXTENSION_CLIENT_LABEL = "轻译浏览器扩展";

export function pairingRequestBody(extensionId: string, version: string) {
  return {
    client_type: "browser_extension" as const,
    client_id: extensionId,
    client_label: EXTENSION_CLIENT_LABEL,
    extension_id: extensionId,
    version,
  };
}

export async function requestManagerPairing(
  localUrl: string,
  extensionId: string,
  version: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PairingStartResult> {
  let resp: Response;
  try {
    resp = await fetchImpl(`${localUrl}/api/v1/extension/pair/request`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(pairingRequestBody(extensionId, version)),
    });
  } catch (err) {
    throw await mapFetchError(localUrl, fetchImpl, err);
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(mapManagerErrorCode(resp.status, data?.error?.code));
  }
  return {
    requestId: String(data.request_id || ""),
    code: String(data.code || ""),
    status: String(data.status || "pending"),
    expiresAt: data.expires_at,
  };
}

export async function pollManagerPairing(
  localUrl: string,
  requestId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<PairingPollResult> {
  let resp: Response;
  try {
    resp = await fetchImpl(
      `${localUrl}/api/v1/extension/pair/poll?request_id=${encodeURIComponent(requestId)}`,
      { method: "GET", cache: "no-store", signal },
    );
  } catch (err) {
    throw await mapFetchError(localUrl, fetchImpl, err, signal);
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(mapManagerErrorCode(resp.status, data?.error?.code));
  }
  return {
    status: data.status || "pending",
    code: data.code,
    token: data.token,
    extensionVersion: data.extension_version,
    apiVersion: Number.isInteger(data.api_version)
      ? data.api_version
      : undefined,
    expiresAt:
      typeof data.expires_at === "string" ? data.expires_at : undefined,
  };
}

export async function sendManagerHeartbeat(
  localUrl: string,
  token: string,
  version: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ManagerHeartbeat> {
  let resp: Response;
  try {
    resp = await fetchImpl(`${localUrl}/api/v1/extension/heartbeat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ version }),
    });
  } catch (err) {
    throw await mapFetchError(localUrl, fetchImpl, err);
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(
      mapManagerErrorCode(resp.status, data?.error?.code, {
        isHeartbeat: true,
      }),
    );
  }
  return {
    ...(data as ManagerHeartbeat),
    routes: normalizeRoutes(data?.routes),
  };
}

export async function lookupManagerBatch(
  localUrl: string,
  token: string,
  params: {
    items: ManagerLookupItem[];
    routing?: string;
    model?: string;
    warmup?: boolean;
  },
  trace: Trace,
  fetchImpl: typeof fetch = fetch,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<ManagerLookupResponse> {
  if (!token) throw new Error("MANAGER_UNPAIRED");
  const timeoutMs = options?.timeoutMs ?? LOOKUP_TIMEOUT_MS;
  const linked = createLinkedAbortController(timeoutMs, options?.signal);
  try {
    let resp: Response;
    try {
      resp = await fetchImpl(`${localUrl}/api/v1/translate/lookup`, {
        method: "POST",
        signal: linked.controller.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          traceparent: traceparent(trace),
        },
        body: JSON.stringify(params),
      });
    } catch (err) {
      throw await mapFetchError(
        localUrl,
        fetchImpl,
        err,
        options?.signal,
        linked.didTimeout(),
      );
    }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(mapManagerErrorCode(resp.status, data?.error?.code));
    }
    return data as ManagerLookupResponse;
  } finally {
    linked.cleanup();
  }
}

function normalizeStreamEvent(parsed: StreamEvent): StreamEvent {
  if (parsed && parsed.type === "segment" && parsed.error) {
    return {
      ...parsed,
      error: mapManagerErrorCode(200, parsed.error),
    };
  }
  return parsed;
}

export async function streamManagerTranslate(
  localUrl: string,
  token: string,
  params: {
    segments: StreamSegmentInput[];
    source_lang: string;
    target_lang: string;
    domain: string;
    routing?: string;
    model?: string;
    tab_id?: number;
    session_id?: string;
    stream_id?: string;
  },
  trace: Trace,
  signal: AbortSignal,
  onEvent: (ev: StreamEvent) => void,
  fetchImpl: typeof fetch = fetch,
  options?: { connectTimeoutMs?: number; idleTimeoutMs?: number },
): Promise<void> {
  if (!token) throw new Error("MANAGER_UNPAIRED");
  const connectTimeoutMs =
    options?.connectTimeoutMs ?? STREAM_CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = options?.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
  const linked = createLinkedAbortController(connectTimeoutMs, signal);

  try {
    let resp: Response;
    try {
      resp = await fetchImpl(`${localUrl}/api/v1/translate/stream`, {
        method: "POST",
        signal: linked.controller.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          traceparent: traceparent(trace),
        },
        body: JSON.stringify(params),
      });
    } catch (err) {
      throw await mapFetchError(
        localUrl,
        fetchImpl,
        err,
        signal,
        linked.didTimeout(),
      );
    }
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}));
      throw new Error(mapManagerErrorCode(resp.status, data?.error?.code));
    }
    if (!resp.body) {
      throw new Error("INVALID_PROVIDER_RESPONSE");
    }

    // Response headers arrived: switch timer to per-chunk idle watchdog.
    linked.resetTimer(idleTimeoutMs);

    // Dedicated TextDecoder per stream so concurrent multi-byte UTF-8 chunks never corrupt each other (E-01).
    const streamDecoder = new TextDecoder();
    const reader = resp.body.getReader();
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        // Any received chunk or heartbeat resets the idle watchdog.
        linked.resetTimer(idleTimeoutMs);
        buffer += streamDecoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line && !line.startsWith(":")) {
            const parsed = JSON.parse(line) as { type?: string };
            if (parsed.type === "ping" || parsed.type === "heartbeat") {
              nl = buffer.indexOf("\n");
              continue;
            }
            onEvent(normalizeStreamEvent(parsed as StreamEvent));
          }
          nl = buffer.indexOf("\n");
        }
      }
      buffer += streamDecoder.decode();
      const tail = buffer.trim();
      if (tail && !tail.startsWith(":")) {
        const parsed = JSON.parse(tail) as { type?: string };
        if (parsed.type !== "ping" && parsed.type !== "heartbeat") {
          onEvent(normalizeStreamEvent(parsed as StreamEvent));
        }
      }
    } catch (err) {
      if (linked.didTimeout()) throw new Error("TIMEOUT");
      if (signal.aborted) throw new Error("CANCELLED");
      throw err;
    } finally {
      reader.releaseLock();
    }
  } finally {
    linked.cleanup();
  }
}

export async function updateManagerStreamPriority(
  localUrl: string,
  token: string,
  streamId: string,
  updates: { index: number; priority: number }[],
  trace: Trace,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!token) throw new Error("MANAGER_UNPAIRED");
  let resp: Response;
  try {
    resp = await fetchImpl(`${localUrl}/api/v1/translate/priority`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        traceparent: traceparent(trace),
      },
      body: JSON.stringify({ stream_id: streamId, updates }),
    });
  } catch (err) {
    throw await mapFetchError(localUrl, fetchImpl, err);
  }
  if (!resp.ok) {
    const data = await resp.json().catch(() => ({}));
    throw new Error(mapManagerErrorCode(resp.status, data?.error?.code));
  }
}

export async function saveRevisionToManager(
  localUrl: string,
  token: string,
  entry: {
    source: string;
    translation: string;
    source_lang: string;
    target_lang: string;
    domain: string;
  },
  trace: Trace,
  fetchImpl: typeof fetch = fetch,
): Promise<{ revision: number; unchanged: boolean }> {
  if (!token) throw new Error("MANAGER_UNPAIRED");
  let resp: Response;
  try {
    resp = await fetchImpl(`${localUrl}/api/v1/revisions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        traceparent: traceparent(trace),
      },
      body: JSON.stringify(entry),
    });
  } catch (err) {
    throw await mapFetchError(localUrl, fetchImpl, err);
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(mapManagerErrorCode(resp.status, data?.error?.code));
  }
  return data;
}

export interface ShowManagerResult {
  ok: boolean;
  opened: "window" | "browser" | "none";
  reachable: boolean;
  errorCode?: string;
}

export async function showManagerDesktopOrWeb(
  localUrl: string,
  token: string,
  hashRoute = "",
  fetchImpl: typeof fetch = fetch,
): Promise<ShowManagerResult> {
  const cleanRoute = sanitizeManagerRoute(hashRoute);
  const health = await probeManagerHealth(localUrl, fetchImpl);
  if (!health.reachable) {
    return {
      ok: false,
      opened: "none",
      reachable: false,
      errorCode: "MANAGER_OFFLINE",
    };
  }
  if (token) {
    try {
      const r = await fetchImpl(`${localUrl}/api/v1/manager/show`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(cleanRoute ? { route: cleanRoute } : {}),
      });
      const data = (await r.json().catch(() => ({}))) as {
        ok?: boolean;
        opened?: string;
        error?: { code?: string };
      };
      if (r.ok && data?.ok !== false) {
        return {
          ok: true,
          opened: data?.opened === "browser" ? "browser" : "window",
          reachable: true,
        };
      }
      return {
        ok: false,
        opened: "none",
        reachable: true,
        errorCode: mapManagerErrorCode(r.status, data?.error?.code),
      };
    } catch {
      return {
        ok: false,
        opened: "none",
        reachable: false,
        errorCode: "MANAGER_OFFLINE",
      };
    }
  }
  // Unpaired state has no auth token for POST /api/v1/manager/show; open the web page directly when reachable.
  const target = `${localUrl}/manage${cleanRoute ? `#${cleanRoute}` : ""}`;
  if (typeof chrome !== "undefined" && chrome.tabs?.create) {
    try {
      await chrome.tabs.create({ url: target, active: true });
      return { ok: true, opened: "browser", reachable: true };
    } catch {
      return {
        ok: false,
        opened: "none",
        reachable: true,
        errorCode: "manager_window_unavailable",
      };
    }
  }
  return {
    ok: false,
    opened: "none",
    reachable: true,
    errorCode: "manager_window_unavailable",
  };
}

export async function inspectLegacyBrowserCache(): Promise<LegacyCacheStatus> {
  let hasOpfsCache = false;
  let opfsBytes = 0;
  try {
    if (typeof navigator !== "undefined" && navigator.storage?.getDirectory) {
      const root = await navigator.storage.getDirectory();
      const cacheDir = await root.getDirectoryHandle(".qingyi-cache-v3");
      hasOpfsCache = true;
      for await (const [, handle] of (cacheDir as any).entries()) {
        if (handle.kind === "file") {
          const f = await handle.getFile();
          opfsBytes += f.size || 0;
        }
      }
    }
  } catch {
    // directory does not exist or unsupported
  }

  let legacyStorageKeys: string[] = [];
  try {
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      const stored = await chrome.storage.local.get(LEGACY_STORAGE_KEYS);
      legacyStorageKeys = LEGACY_STORAGE_KEYS.filter(
        (k) => stored[k] !== undefined,
      );
    }
  } catch {
    // ignore
  }

  return { hasOpfsCache, opfsBytes, legacyStorageKeys };
}

export async function clearLegacyBrowserCache(): Promise<{
  removedOpfs: boolean;
  removedKeys: number;
}> {
  let removedOpfs = false;
  try {
    if (typeof navigator !== "undefined" && navigator.storage?.getDirectory) {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(".qingyi-cache-v3", { recursive: true });
      removedOpfs = true;
    }
  } catch {
    // already absent
  }

  let removedKeys = 0;
  try {
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      const stored = await chrome.storage.local.get(LEGACY_STORAGE_KEYS);
      const present = LEGACY_STORAGE_KEYS.filter(
        (k) => stored[k] !== undefined,
      );
      if (present.length > 0) {
        await chrome.storage.local.remove(present);
        removedKeys = present.length;
      }
    }
  } catch {
    // ignore
  }

  return { removedOpfs, removedKeys };
}
