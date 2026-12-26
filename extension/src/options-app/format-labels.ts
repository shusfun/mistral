import { resolvePageError, type PageUiLang } from "../inpage/errors-lite";

// Permanent pairing poll errors: retrying them wastes requests and delays user action.
const PERMANENT_PAIRING_ERROR_CODES = new Set<string>([
  "pairing_not_found",
  "origin_rejected",
  "invalid_params",
  "PAIRING_EXPIRED",
  "PAIRING_REJECTED",
  "pairing_not_pending",
  "invalid_client_id",
  "loopback_required",
  "host_rejected",
  "forbidden",
]);

export type PairingPollErrorAction =
  | { stop: true; outcome: "expired" | "rejected" | "failed"; code: string }
  | { stop: false; code: string };

export function isPermanentPairingError(code?: string | null): boolean {
  if (!code) return false;
  return PERMANENT_PAIRING_ERROR_CODES.has(code.trim());
}

export function classifyPairingPollError(err: unknown): PairingPollErrorAction {
  const code = err instanceof Error ? err.message.trim() : String(err || "").trim();
  if (!isPermanentPairingError(code)) {
    return { stop: false, code: code || "NETWORK_OR_RESPONSE_ERROR" };
  }
  if (code === "pairing_not_found" || code === "PAIRING_EXPIRED") {
    return { stop: true, outcome: "expired", code };
  }
  if (code === "PAIRING_REJECTED") {
    return { stop: true, outcome: "rejected", code };
  }
  return { stop: true, outcome: "failed", code };
}

// Canonical routing labels aligned with web/src/pages/TranslatePage.tsx.
export function formatRoutingLabel(
  routing: string | undefined,
  lang: PageUiLang,
): string {
  const en = lang === "en";
  switch (routing) {
    case "local-first":
      return en ? "Route order" : "按路由表";
    case "local-only":
      return en ? "Local only" : "仅本地";
    case "cloud-only":
      return en ? "Cloud only" : "仅云端";
    default:
      return routing || "";
  }
}

export function computeCooldownSeconds(
  until: string | undefined,
  nowMs = Date.now(),
): number | null {
  if (!until) return null;
  const ts = Date.parse(until);
  if (!Number.isFinite(ts)) return null;
  const remaining = Math.ceil((ts - nowMs) / 1000);
  return remaining > 0 ? remaining : 0;
}

export function formatRouteReason(
  route: { state: string; until?: string; last_error?: string },
  lang: PageUiLang,
  nowMs = Date.now(),
): { text: string; tooltip: string } {
  const en = lang === "en";
  const resolvedMsg = route.last_error
    ? resolvePageError(route.last_error, lang).message
    : "";

  if (route.state === "cooldown") {
    const secs = computeCooldownSeconds(route.until, nowMs);
    const countdown =
      secs !== null && secs > 0
        ? en
          ? `${secs}s left`
          : `剩余 ${secs} 秒`
        : en
          ? "retrying soon"
          : "即将重试";
    if (resolvedMsg) {
      const line = en ? `${countdown} · ${resolvedMsg}` : `${countdown} · ${resolvedMsg}`;
      return { text: line, tooltip: line };
    }
    const fallback = en
      ? `Temporarily paused (${countdown})`
      : `暂时冷却（${countdown}）`;
    return { text: fallback, tooltip: fallback };
  }

  if (route.state === "half_open") {
    if (resolvedMsg) {
      const line = en
        ? `Waiting to retry · ${resolvedMsg}`
        : `等待重试 · ${resolvedMsg}`;
      return { text: line, tooltip: line };
    }
    const fallback = en
      ? "Previous request failed; waiting to probe recovery"
      : "上次请求异常，等待探测恢复";
    return { text: fallback, tooltip: fallback };
  }

  if (resolvedMsg) {
    return { text: resolvedMsg, tooltip: resolvedMsg };
  }

  return { text: "", tooltip: "" };
}
