import { traceparent } from "./trace";
import { decoder, type Trace } from "./types";

export interface ManagerHealth {
  reachable: boolean;
  ok: boolean;
  version?: string;
  extensionVersion?: string;
  instance?: string;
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
}

export interface ManagerLookupItem {
  source: string;
  source_lang: string;
  target_lang: string;
  domain: string;
}

export interface ManagerLookupResponse {
  translations: (string | null)[];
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
      error?: string;
      fallback_reason?: string;
    }
  | {
      type: "done";
      completed: number;
      failed: number;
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

export interface WakeRetryOptions {
  maxWaitMs?: number;
  wakingNoticeMs?: number;
  onWaking?: (attempt: number, elapsedMs: number) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
}

export const WAKE_RETRY_MAX_MS = 90_000;
export const WAKE_NOTICE_DELAY_MS = 800;
const WAKE_RETRY_DELAYS_MS = [500, 1000, 2000, 3000, 5000];

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("CANCELLED"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("CANCELLED"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchWithWakeRetry(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
  retry?: WakeRetryOptions,
): Promise<Response> {
  const maxWaitMs = retry?.maxWaitMs ?? WAKE_RETRY_MAX_MS;
  const wakingNoticeMs = retry?.wakingNoticeMs ?? WAKE_NOTICE_DELAY_MS;
  const now = retry?.now ?? (() => Date.now());
  const sleep = retry?.sleep ?? defaultSleep;
  const signal = retry?.signal ?? (init.signal ?? undefined);
  const startedAt = now();
  const deadline = startedAt + Math.max(0, maxWaitMs);
  let attempt = 0;
  let notifiedSlow = false;

  while (true) {
    if (signal?.aborted) {
      throw new Error("CANCELLED");
    }
    let resp: Response | undefined;
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    if (!notifiedSlow && retry?.onWaking && wakingNoticeMs >= 0) {
      slowTimer = setTimeout(() => {
        if (!notifiedSlow && !signal?.aborted) {
          notifiedSlow = true;
          retry.onWaking?.(attempt + 1, now() - startedAt);
        }
      }, wakingNoticeMs);
    }
    try {
      resp = await fetchImpl(url, init);
    } catch {
      if (signal?.aborted) {
        throw new Error("CANCELLED");
      }
    } finally {
      if (slowTimer !== undefined) {
        clearTimeout(slowTimer);
      }
    }

    if (resp && resp.status !== 503) {
      return resp;
    }

    const elapsed = now() - startedAt;
    const remaining = deadline - now();
    if (remaining <= 0) {
      if (resp && resp.status === 503) {
        const data = await resp.json().catch(() => ({}));
        if (data?.error?.code === "manager_updating") {
          throw new Error("MANAGER_UPDATING");
        }
      }
      throw new Error("MANAGER_OFFLINE");
    }

    if (resp) {
      await resp.body?.cancel?.().catch(() => {});
    }
    attempt++;
    notifiedSlow = true;
    retry?.onWaking?.(attempt, elapsed);
    const rawDelay =
      WAKE_RETRY_DELAYS_MS[
        Math.min(attempt - 1, WAKE_RETRY_DELAYS_MS.length - 1)
      ];
    const delay = Math.min(rawDelay, remaining);
    await sleep(delay, signal);
  }
}

function mapManagerErrorCode(status: number, bodyCode?: string): string {
  if (status === 401 || status === 403 || bodyCode === "invalid_token") {
    return "MANAGER_UNPAIRED";
  }
  if (bodyCode === "manager_updating") return "MANAGER_UPDATING";
  if (bodyCode === "DAILY_QUOTA_REACHED") return "DAILY_QUOTA_REACHED";
  if (bodyCode === "cloud_not_configured" || bodyCode === "cloud_key_required") {
    return "KEY_REQUIRED";
  }
  if (bodyCode === "deepl_key_required") return "DEEPL_KEY_REQUIRED";
  if (bodyCode === "runtime_stopped") return "LOCAL_RUNTIME_STOPPED";
  if (bodyCode === "runtime_cooldown") return "LOCAL_RUNTIME_COOLDOWN";
  if (bodyCode === "install_engine_and_model_first" || bodyCode === "model_not_installed") {
    return "LOCAL_MODEL_NOT_INSTALLED";
  }
  if (bodyCode) return bodyCode;
  return `LOCAL_HTTP_${status}`;
}

export async function probeManagerHealth(
  localUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 2500,
): Promise<ManagerHealth> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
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
    };
  } catch {
    return { reachable: false, ok: false };
  } finally {
    clearTimeout(timer);
  }
}

export async function requestManagerPairing(
  localUrl: string,
  extensionId: string,
  version: string,
  fetchImpl: typeof fetch = fetch,
  retry?: WakeRetryOptions,
): Promise<PairingStartResult> {
  const resp = await fetchWithWakeRetry(
    `${localUrl}/api/v1/extension/pair/request`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ extension_id: extensionId, version }),
    },
    fetchImpl,
    retry,
  );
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
  retry?: WakeRetryOptions,
): Promise<PairingPollResult> {
  const resp = await fetchWithWakeRetry(
    `${localUrl}/api/v1/extension/pair/poll?request_id=${encodeURIComponent(requestId)}`,
    { method: "GET", cache: "no-store" },
    fetchImpl,
    retry,
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(mapManagerErrorCode(resp.status, data?.error?.code));
  }
  return {
    status: data.status || "pending",
    code: data.code,
    token: data.token,
    extensionVersion: data.extension_version,
  };
}

export async function sendManagerHeartbeat(
  localUrl: string,
  token: string,
  version: string,
  fetchImpl: typeof fetch = fetch,
  retry?: WakeRetryOptions,
) {
  const resp = await fetchWithWakeRetry(
    `${localUrl}/api/v1/extension/heartbeat`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ version }),
    },
    fetchImpl,
    retry,
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(mapManagerErrorCode(resp.status, data?.error?.code));
  }
  return data as {
    ok: boolean;
    manager_version: string;
    extension_version: string;
    routing: string;
    default_target_lang: string;
    cloud_configured: boolean;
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
  retry?: WakeRetryOptions,
): Promise<ManagerLookupResponse> {
  if (!token) throw new Error("MANAGER_UNPAIRED");
  const resp = await fetchWithWakeRetry(
    `${localUrl}/api/v1/translate/lookup`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        traceparent: traceparent(trace),
      },
      body: JSON.stringify(params),
    },
    fetchImpl,
    retry,
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(mapManagerErrorCode(resp.status, data?.error?.code));
  }
  return data as ManagerLookupResponse;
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
  retry?: WakeRetryOptions,
): Promise<void> {
  if (!token) throw new Error("MANAGER_UNPAIRED");
  const resp = await fetchWithWakeRetry(
    `${localUrl}/api/v1/translate/stream`,
    {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        traceparent: traceparent(trace),
      },
      body: JSON.stringify(params),
    },
    fetchImpl,
    { ...retry, signal },
  );
  if (!resp.ok) {
    const data = await resp.json().catch(() => ({}));
    throw new Error(mapManagerErrorCode(resp.status, data?.error?.code));
  }
  if (!resp.body) {
    throw new Error("INVALID_PROVIDER_RESPONSE");
  }

  const reader = resp.body.getReader();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          const parsed = JSON.parse(line) as StreamEvent;
          onEvent(parsed);
        }
        nl = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    const tail = buffer.trim();
    if (tail) {
      onEvent(JSON.parse(tail) as StreamEvent);
    }
  } catch (err) {
    if (signal.aborted) throw new Error("CANCELLED");
    throw err;
  } finally {
    reader.releaseLock();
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
  const resp = await fetchWithWakeRetry(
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
    fetchImpl,
    retry,
  );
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
  retry?: WakeRetryOptions,
): Promise<{ revision: number; unchanged: boolean }> {
  if (!token) throw new Error("MANAGER_UNPAIRED");
  const resp = await fetchWithWakeRetry(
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
    fetchImpl,
    retry,
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(mapManagerErrorCode(resp.status, data?.error?.code));
  }
  return data;
}

export async function showManagerDesktopOrWeb(
  localUrl: string,
  token: string,
  hashRoute = "",
  fetchImpl: typeof fetch = fetch,
): Promise<{ opened: "desktop" | "tab"; reachable: boolean }> {
  const health = await probeManagerHealth(localUrl, fetchImpl);
  if (health.reachable && token && !hashRoute) {
    try {
      const r = await fetchImpl(`${localUrl}/api/v1/manager/show`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (r.ok) {
        return { opened: "desktop", reachable: true };
      }
      if (r.status === 409) {
        const body = await r.json().catch(() => ({}));
        if (body?.error?.code === "plugin_managed_ui") {
          throw new Error("PLUGIN_MANAGED_UI");
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message === "PLUGIN_MANAGED_UI") {
        throw err;
      }
      // fall through to browser tab
    }
  }
  const target = `${localUrl}/manage${hashRoute ? `#${hashRoute.replace(/^#/, "")}` : ""}`;
  if (typeof chrome !== "undefined" && chrome.tabs?.create) {
    await chrome.tabs.create({ url: target, active: true });
  }
  return { opened: "tab", reachable: health.reachable };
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
