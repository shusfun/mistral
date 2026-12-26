export interface WakeRetryOptions {
  maxWaitMs?: number;
  wakingNoticeMs?: number;
  onWaking?: (attempt: number, elapsedMs: number) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

export const WAKE_RETRY_MAX_MS = 90_000;
export const WAKE_REFUSED_MAX_MS = 10_000;
export const WAKE_NOTICE_DELAY_MS = 800;
const WAKE_RETRY_DELAYS_MS = [500, 1000, 2000, 3000, 5000];

export type WakeRetryDecision =
  | boolean
  | {
      retry: boolean;
      delayMs?: number;
      refused?: boolean;
      fatalError?: Error;
    };

export function isFatalWakeText(text: string): boolean {
  if (!text) return false;
  return (
    text.includes("启动超时") ||
    text.includes("后端端口") ||
    (text.includes("唤醒服务") &&
      (text.includes("失败") || text.includes("超时")))
  );
}

export function parseRetryableWakeText(text: string): {
  retryable: boolean;
  delayMs?: number;
} {
  if (!text) return { retryable: false };
  const lower = text.toLowerCase();
  const retryable =
    text.includes("等待重活名额") ||
    lower.includes("waiting for workload lease") ||
    text.includes("唤醒过于频繁") ||
    lower.includes("wake rate limited") ||
    text.includes("并发连接数已达上限");
  if (!retryable) return { retryable: false };
  const match = text.match(/请\s*(\d+(?:\.\d+)?)\s*秒后重试/);
  if (match) {
    const sec = Number(match[1]);
    if (Number.isFinite(sec) && sec > 0) {
      return { retryable: true, delayMs: Math.round(sec * 1000) };
    }
  }
  return { retryable: true };
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("CANCELLED"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("CANCELLED"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface WithWakeRetryOptions extends WakeRetryOptions {
  signal?: AbortSignal;
  isWaking: (
    resp: Response | undefined,
    err: unknown,
  ) => Promise<WakeRetryDecision>;
  onExhausted?: (resp: Response | undefined, err: unknown) => Promise<never>;
}

/**
 * Retries a single HTTP request attempt only while the manager is waking/restarting.
 * Connection-refused failures use a shorter budget (`WAKE_REFUSED_MAX_MS`).
 * Each call to `attempt` should enforce its own per-request timeout.
 */
export async function withWakeRetry(
  attempt: () => Promise<Response>,
  opts: WithWakeRetryOptions,
): Promise<Response> {
  const rawMaxWaitMs = opts.maxWaitMs ?? WAKE_RETRY_MAX_MS;
  const maxWaitMs = Math.max(
    0,
    Number.isFinite(rawMaxWaitMs) ? rawMaxWaitMs : WAKE_RETRY_MAX_MS,
  );
  const wakingNoticeMs = opts.wakingNoticeMs ?? WAKE_NOTICE_DELAY_MS;
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? defaultSleep;
  const signal = opts.signal;
  const startedAt = now();
  const deadline = startedAt + maxWaitMs;
  const refusedDeadline = startedAt + Math.min(maxWaitMs, WAKE_REFUSED_MAX_MS);

  let attemptCount = 0;
  let notifiedSlow = false;

  while (true) {
    if (signal?.aborted) {
      throw new Error("CANCELLED");
    }

    let resp: Response | undefined;
    let err: unknown;
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    if (!notifiedSlow && opts.onWaking && wakingNoticeMs >= 0) {
      slowTimer = setTimeout(() => {
        if (!notifiedSlow && !signal?.aborted) {
          notifiedSlow = true;
          opts.onWaking?.(attemptCount + 1, now() - startedAt);
        }
      }, wakingNoticeMs);
    }

    try {
      resp = await attempt();
    } catch (caught) {
      err = caught;
    } finally {
      if (slowTimer !== undefined) {
        clearTimeout(slowTimer);
      }
    }

    if (
      signal?.aborted ||
      (err instanceof Error && err.message === "CANCELLED")
    ) {
      throw new Error("CANCELLED");
    }

    const elapsed = now() - startedAt;
    const remaining = deadline - now();

    // Skip health probes on per-attempt timeout once the retry budget is already exhausted.
    if (
      !resp &&
      err instanceof Error &&
      err.message === "TIMEOUT" &&
      remaining <= 0
    ) {
      if (opts.onExhausted) {
        return await opts.onExhausted(undefined, err);
      }
      throw err;
    }

    const rawDecision = await opts.isWaking(resp, err);
    const decision =
      typeof rawDecision === "boolean" ? { retry: rawDecision } : rawDecision;

    if (decision.fatalError) {
      await resp?.body?.cancel?.().catch(() => {});
      throw decision.fatalError;
    }

    if (!decision.retry) {
      if (resp !== undefined) {
        return resp;
      }
      throw err;
    }

    const effectiveRemaining = decision.refused
      ? refusedDeadline - now()
      : remaining;

    if (effectiveRemaining <= 0) {
      if (opts.onExhausted) {
        return await opts.onExhausted(resp, err);
      }
      await resp?.body?.cancel?.().catch(() => {});
      throw err ?? new Error("MANAGER_OFFLINE");
    }

    if (resp) {
      await resp.body?.cancel?.().catch(() => {});
    }

    attemptCount++;
    notifiedSlow = true;
    opts.onWaking?.(attemptCount, elapsed);
    const rawDelay =
      decision.delayMs !== undefined && decision.delayMs > 0
        ? decision.delayMs
        : WAKE_RETRY_DELAYS_MS[
            Math.min(attemptCount - 1, WAKE_RETRY_DELAYS_MS.length - 1)
          ];
    const delay = Math.min(rawDelay, effectiveRemaining);
    await sleep(delay, signal);
  }
}
