import { probeManagerHealth } from "./manager-show";
import {
  isFatalWakeText,
  parseRetryableWakeText,
  type WakeRetryDecision,
} from "./wake-retry";

export function createLinkedAbortController(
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

export function readErrorCode(data: any): string {
  return typeof data?.error?.code === "string" ? data.error.code.trim() : "";
}

export function readFailureCategory(data: any): string | undefined {
  return typeof data?.error?.last_failure?.category === "string"
    ? data.error.last_failure.category
    : undefined;
}

export function isWakingCode(code: string): boolean {
  return !code || code === "waking" || code === "manager_updating";
}

export async function mapFetchError(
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

export function createWakeHandlers(
  localUrl: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
) {
  return {
    isWaking: async (
      resp: Response | undefined,
      err: unknown,
    ): Promise<WakeRetryDecision> => {
      if (resp) {
        if (resp.status !== 503) return false;
        const contentType = (
          resp.headers.get("content-type") || ""
        ).toLowerCase();
        if (contentType.includes("json")) {
          const data = await resp.clone().json().catch(() => ({}));
          return isWakingCode(readErrorCode(data));
        }
        const text = await resp.clone().text().catch(() => "");
        if (isFatalWakeText(text)) {
          return { retry: false, fatalError: new Error("MANAGER_WAKE_FAILED") };
        }
        const parsed = parseRetryableWakeText(text);
        if (parsed.retryable) {
          return { retry: true, delayMs: parsed.delayMs };
        }
        // Empty or unrecognized non-JSON 503 behaves as transient waking/proxy error.
        return { retry: true };
      }
      if (signal?.aborted) return false;
      if (err instanceof Error && err.message === "CANCELLED") return false;
      if (err instanceof Error && err.message.startsWith("MANAGER_")) {
        return false;
      }
      if (err instanceof Error && err.message === "TIMEOUT") {
        const health = await probeManagerHealth(localUrl, fetchImpl);
        return !(health.reachable && health.ok);
      }
      return { retry: true, refused: true };
    },
    onExhausted: async (
      resp: Response | undefined,
      err: unknown,
    ): Promise<never> => {
      if (resp && resp.status === 503) {
        const contentType = (
          resp.headers.get("content-type") || ""
        ).toLowerCase();
        if (contentType.includes("json")) {
          const data = await resp.clone().json().catch(() => ({}));
          await resp.body?.cancel?.().catch(() => {});
          if (readErrorCode(data) === "manager_updating") {
            throw new Error("MANAGER_UPDATING");
          }
        } else {
          await resp.body?.cancel?.().catch(() => {});
        }
        throw new Error("MANAGER_OFFLINE");
      }
      const timedOut = err instanceof Error && err.message === "TIMEOUT";
      throw await mapFetchError(localUrl, fetchImpl, err, signal, timedOut);
    },
  };
}

export async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  if (timeoutMs <= 0) {
    try {
      return await fetchImpl(url, { ...init, signal });
    } catch (err) {
      if (signal?.aborted) throw new Error("CANCELLED");
      throw err;
    }
  }
  const linked = createLinkedAbortController(timeoutMs, signal);
  try {
    return await fetchImpl(url, { ...init, signal: linked.controller.signal });
  } catch (err) {
    if (signal?.aborted) throw new Error("CANCELLED");
    if (linked.didTimeout()) throw new Error("TIMEOUT");
    throw err;
  } finally {
    linked.cleanup();
  }
}
