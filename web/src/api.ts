export class ApiError extends Error {
  status: number;
  raw?: string;
  conflictKind?: string;
  conflictId?: string;
  activeRequests?: number;
  constructor(
    code: string,
    status = 0,
    raw?: string,
    extra?: {
      conflictKind?: string;
      conflictId?: string;
      activeRequests?: number;
    },
  ) {
    super(code);
    this.status = status;
    this.raw = raw;
    this.conflictKind = extra?.conflictKind;
    this.conflictId = extra?.conflictId;
    this.activeRequests = extra?.activeRequests;
  }
}

export const newTrace = (): string =>
  "00-" +
  crypto.randomUUID().replace(/-/g, "") +
  "-" +
  crypto.randomUUID().replace(/-/g, "").slice(0, 16) +
  "-01";

export const childTrace = (trace: string): string =>
  trace.slice(0, 36) +
  crypto.randomUUID().replace(/-/g, "").slice(0, 16) +
  "-01";

interface BufferedUiEvent {
  traceparent: string;
  phase: string;
  outcome: string;
  duration_ms: number;
}

const bufferedEvents: BufferedUiEvent[] = [];
let flushTimer: ReturnType<typeof setTimeout> | undefined;

export function recordUiTrace(
  trace: string,
  phase: string,
  outcome: string,
  durationMs = 0,
) {
  if (bufferedEvents.length >= 100) bufferedEvents.shift();
  bufferedEvents.push({
    traceparent: trace,
    phase,
    outcome,
    duration_ms: Math.max(0, Math.round(durationMs)),
  });
  if (!flushTimer) {
    flushTimer = setTimeout(flushUiTraces, 1200);
  }
}

export function flushUiTraces() {
  clearTimeout(flushTimer);
  flushTimer = undefined;
  const events = bufferedEvents.splice(0);
  if (!events.length) return;
  void fetch("/api/v1/ui-events", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Mistral-UI": "1",
      traceparent: newTrace(),
    },
    body: JSON.stringify({ events }),
    keepalive: true,
  }).catch(() => {});
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushUiTraces);
}

let onAuthRequiredCallback: (() => void) | null = null;
export async function traceUiSave(action: (trace: string) => Promise<void>) {
  const trace = newTrace();
  const started = performance.now();
  recordUiTrace(trace, "ui.start", "started");
  try {
    await action(trace);
    recordUiTrace(trace, "ui.end", "success", performance.now() - started);
  } catch (error) {
    recordUiTrace(trace, "ui.end", "failed", performance.now() - started);
    throw error;
  }
}
export function onAuthRequired(cb: () => void) {
  onAuthRequiredCallback = cb;
  return () => {
    if (onAuthRequiredCallback === cb) onAuthRequiredCallback = null;
  };
}

// M-04, M-05, M-07, M-S13: Unified API helper sending X-Mistral-UI: 1, distinguishing 401 from network/5xx
export async function api<T = any>(
  path: string,
  body?: unknown,
  options: {
    method?: string;
    signal?: AbortSignal;
    trace?: string;
    tokenOverride?: string;
    suppressAuthTrigger?: boolean;
    /** 后台/轮询/SSE 触发的静默请求，不上报 POST /api/v1/ui-events。 */
    silent?: boolean;
  } = {},
): Promise<T> {
  const rootTrace = options.trace || newTrace();
  const span = childTrace(rootTrace);
  const started = performance.now();
  const traceUi = (phase: string, outcome: string, durationMs = 0) => {
    if (!options.silent) recordUiTrace(span, phase, outcome, durationMs);
  };
  traceUi("request.start", "started");

  const headers: Record<string, string> = {
    traceparent: span,
    "X-Mistral-UI": "1",
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (options.tokenOverride) {
    headers["Authorization"] = `Bearer ${options.tokenOverride}`;
  }

  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method || (body === undefined ? "GET" : "POST"),
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: options.signal,
    });
  } catch (err: any) {
    if (err?.name === "AbortError" || options.signal?.aborted) {
      traceUi("request.end", "cancelled", performance.now() - started);
      throw new ApiError("cancelled", 0);
    }
    traceUi("request.failed", "failed", performance.now() - started);
    throw new ApiError("networkError", 0, err?.message);
  }

  let data: any = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      traceUi("request.end", "failed", performance.now() - started);
      throw new ApiError("invalid_response", response.status);
    }
  }

  traceUi(
    "request.end",
    response.ok ? "success" : "failed",
    performance.now() - started,
  );

  if (!response.ok) {
    const code =
      (typeof data?.error === "string" ? data.error : data?.error?.code) ||
      (response.status === 401 ? "invalid_token" : `local_http_${response.status}`);
    // M-04: ONLY trigger auth modal on HTTP 401, never on 500/503/network failures!
    if (response.status === 401 && !options.suppressAuthTrigger) {
      onAuthRequiredCallback?.();
    }
    throw new ApiError(code, response.status, data?.error?.detail, {
      conflictKind:
        typeof data?.error?.conflict_kind === "string"
          ? data.error.conflict_kind
          : undefined,
      conflictId:
        typeof data?.error?.conflict_id === "string"
          ? data.error.conflict_id
          : undefined,
      activeRequests:
        typeof data?.error?.active_requests === "number"
          ? data.error.active_requests
          : undefined,
    });
  }

  return data as T;
}
