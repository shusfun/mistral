import { traceparent } from "./trace";
import type { Trace } from "./types";
import { mapManagerErrorCode } from "./manager-errors";
import {
  createLinkedAbortController,
  createWakeHandlers,
  fetchWithTimeout,
  readFailureCategory,
} from "./manager-http";
import {
  LOOKUP_TIMEOUT_MS,
  STREAM_CONNECT_TIMEOUT_MS,
  STREAM_IDLE_TIMEOUT_MS,
  normalizeRoutes,
  pairingRequestBody,
  type ManagerHeartbeat,
  type ManagerLookupItem,
  type ManagerLookupResponse,
  type PairingPollResult,
  type PairingStartResult,
  type StreamEvent,
  type StreamSegmentInput,
} from "./manager-types";
import { withWakeRetry, type WakeRetryOptions } from "./wake-retry";

export {
  CLIENT_API_VERSION,
  MIN_MANAGER_API_VERSION,
  LOOKUP_TIMEOUT_MS,
  STREAM_CONNECT_TIMEOUT_MS,
  STREAM_IDLE_TIMEOUT_MS,
  ALLOWED_MANAGER_ROUTES,
  EXTENSION_CLIENT_LABEL,
  sanitizeManagerRoute,
  checkApiCompatibility,
  normalizeRoutes,
  pairingRequestBody,
  type ManagerHealth,
  type ManagerRouteState,
  type ManagerRoute,
  type ManagerHeartbeat,
  type ManagerCapabilities,
  type ApiCompatibility,
  type PairingStartResult,
  type PairingPollResult,
  type ManagerLookupItem,
  type ManagerLookupResponse,
  type StreamSegmentInput,
  type StreamEvent,
  type ShowManagerResult,
} from "./manager-types";
export {
  mapBusinessErrorCode,
  mapFailureCategory,
  mapManagerErrorCode,
  type ManagerErrorOptions,
} from "./manager-errors";
export {
  inspectLegacyBrowserCache,
  clearLegacyBrowserCache,
  type LegacyCacheStatus,
} from "./legacy-cache";
export {
  WAKE_RETRY_MAX_MS,
  WAKE_REFUSED_MAX_MS,
  WAKE_NOTICE_DELAY_MS,
  isFatalWakeText,
  parseRetryableWakeText,
  withWakeRetry,
  type WakeRetryDecision,
  type WakeRetryOptions,
} from "./wake-retry";
export {
  probeManagerHealth,
  fetchManagerCapabilities,
  showManagerDesktopOrWeb,
} from "./manager-show";

export async function requestManagerPairing(
  localUrl: string,
  extensionId: string,
  version: string,
  fetchImpl: typeof fetch = fetch,
  retry?: WakeRetryOptions,
): Promise<PairingStartResult> {
  const resp = await withWakeRetry(
    () =>
      fetchWithTimeout(
        fetchImpl,
        `${localUrl}/api/v1/extension/pair/request`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(pairingRequestBody(extensionId, version)),
        },
        0,
      ),
    { ...retry, ...createWakeHandlers(localUrl, fetchImpl) },
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(
      mapManagerErrorCode(resp.status, data?.error?.code, {
        failureCategory: readFailureCategory(data),
      }),
    );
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
  retry?: WakeRetryOptions,
): Promise<PairingPollResult> {
  const resp = await withWakeRetry(
    () =>
      fetchWithTimeout(
        fetchImpl,
        `${localUrl}/api/v1/extension/pair/poll?request_id=${encodeURIComponent(requestId)}`,
        { method: "GET", cache: "no-store" },
        0,
        signal,
      ),
    { ...retry, signal, ...createWakeHandlers(localUrl, fetchImpl, signal) },
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(
      mapManagerErrorCode(resp.status, data?.error?.code, {
        failureCategory: readFailureCategory(data),
      }),
    );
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
  retry?: WakeRetryOptions,
): Promise<ManagerHeartbeat> {
  const resp = await withWakeRetry(
    () =>
      fetchWithTimeout(
        fetchImpl,
        `${localUrl}/api/v1/extension/heartbeat`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ version }),
        },
        0,
      ),
    { ...retry, ...createWakeHandlers(localUrl, fetchImpl) },
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(
      mapManagerErrorCode(resp.status, data?.error?.code, {
        isHeartbeat: true,
        failureCategory: readFailureCategory(data),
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
  options?: { signal?: AbortSignal; timeoutMs?: number } & WakeRetryOptions,
): Promise<ManagerLookupResponse> {
  if (!token) throw new Error("MANAGER_UNPAIRED");
  const timeoutMs = options?.timeoutMs ?? LOOKUP_TIMEOUT_MS;
  const signal = options?.signal;
  let activeLinked: ReturnType<typeof createLinkedAbortController> | undefined;
  try {
    const resp = await withWakeRetry(
      async () => {
        activeLinked?.cleanup();
        const attemptLinked = createLinkedAbortController(timeoutMs, signal);
        activeLinked = attemptLinked;
        try {
          return await fetchImpl(`${localUrl}/api/v1/translate/lookup`, {
            method: "POST",
            signal: attemptLinked.controller.signal,
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
              traceparent: traceparent(trace),
            },
            body: JSON.stringify(params),
          });
        } catch (err) {
          attemptLinked.cleanup();
          activeLinked = undefined;
          if (signal?.aborted) throw new Error("CANCELLED");
          if (attemptLinked.didTimeout()) throw new Error("TIMEOUT");
          throw err;
        }
      },
      { ...options, signal, ...createWakeHandlers(localUrl, fetchImpl, signal) },
    );
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(
        mapManagerErrorCode(resp.status, data?.error?.code, {
          failureCategory: readFailureCategory(data),
        }),
      );
    }
    return data as ManagerLookupResponse;
  } finally {
    activeLinked?.cleanup();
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
  options?: {
    connectTimeoutMs?: number;
    idleTimeoutMs?: number;
  } & WakeRetryOptions,
): Promise<void> {
  if (!token) throw new Error("MANAGER_UNPAIRED");
  const connectTimeoutMs =
    options?.connectTimeoutMs ?? STREAM_CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = options?.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
  let activeLinked: ReturnType<typeof createLinkedAbortController> | undefined;

  try {
    const resp = await withWakeRetry(
      async () => {
        activeLinked?.cleanup();
        const attemptLinked = createLinkedAbortController(
          connectTimeoutMs,
          signal,
        );
        activeLinked = attemptLinked;
        try {
          return await fetchImpl(`${localUrl}/api/v1/translate/stream`, {
            method: "POST",
            signal: attemptLinked.controller.signal,
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
              traceparent: traceparent(trace),
            },
            body: JSON.stringify(params),
          });
        } catch (err) {
          attemptLinked.cleanup();
          activeLinked = undefined;
          if (signal.aborted) throw new Error("CANCELLED");
          if (attemptLinked.didTimeout()) throw new Error("TIMEOUT");
          throw err;
        }
      },
      { ...options, signal, ...createWakeHandlers(localUrl, fetchImpl, signal) },
    );
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}));
      throw new Error(
        mapManagerErrorCode(resp.status, data?.error?.code, {
          failureCategory: readFailureCategory(data),
        }),
      );
    }
    if (!resp.body) {
      throw new Error("INVALID_PROVIDER_RESPONSE");
    }

    const linked = activeLinked!;
    // Response headers arrived: switch timer to per-chunk idle watchdog (never retried after this point).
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
    activeLinked?.cleanup();
  }
}

export async function updateManagerStreamPriority(
  localUrl: string,
  token: string,
  streamId: string,
  updates: { index: number; priority: number }[],
  trace: Trace,
  fetchImpl: typeof fetch = fetch,
  retry?: WakeRetryOptions,
): Promise<void> {
  if (!token) throw new Error("MANAGER_UNPAIRED");
  const resp = await withWakeRetry(
    () =>
      fetchWithTimeout(
        fetchImpl,
        `${localUrl}/api/v1/translate/priority`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
            traceparent: traceparent(trace),
          },
          body: JSON.stringify({ stream_id: streamId, updates }),
        },
        0,
      ),
    { ...retry, ...createWakeHandlers(localUrl, fetchImpl) },
  );
  if (!resp.ok) {
    const data = await resp.json().catch(() => ({}));
    throw new Error(
      mapManagerErrorCode(resp.status, data?.error?.code, {
        failureCategory: readFailureCategory(data),
      }),
    );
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
  retry?: WakeRetryOptions,
): Promise<{ revision: number; unchanged: boolean }> {
  if (!token) throw new Error("MANAGER_UNPAIRED");
  const resp = await withWakeRetry(
    () =>
      fetchWithTimeout(
        fetchImpl,
        `${localUrl}/api/v1/revisions`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
            traceparent: traceparent(trace),
          },
          body: JSON.stringify(entry),
        },
        0,
      ),
    { ...retry, ...createWakeHandlers(localUrl, fetchImpl) },
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(
      mapManagerErrorCode(resp.status, data?.error?.code, {
        failureCategory: readFailureCategory(data),
      }),
    );
  }
  return data;
}
