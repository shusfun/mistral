import { DEFAULT_TRANSLATION_LIMITS, normalizeLimits } from "./segments";
import { mapManagerErrorCode } from "./manager-errors";
import {
  sanitizeManagerRoute,
  type ManagerCapabilities,
  type ManagerHealth,
  type ShowManagerResult,
} from "./manager-types";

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
      method: "POST",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: ac.signal,
    });
    if (!resp.ok) {
      const data = (await resp.json().catch(() => ({}))) as {
        error?: { code?: string };
      };
      return {
        limits: { ...DEFAULT_TRANSLATION_LIMITS },
        ok: false,
        status: resp.status,
        errorCode: mapManagerErrorCode(resp.status, data?.error?.code),
      };
    }
    const data = await resp.json().catch(() => null);
    if (!data || typeof data !== "object") {
      return { limits: { ...DEFAULT_TRANSLATION_LIMITS }, ok: false };
    }
    // Compatible with O(1) lightweight response containing only { limits } (and optional empty features).
    return {
      limits: normalizeLimits((data as { limits?: unknown }).limits),
      ok: true,
    };
  } catch {
    return { limits: { ...DEFAULT_TRANSLATION_LIMITS }, ok: false };
  } finally {
    clearTimeout(timer);
  }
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
        error?: { code?: string; last_failure?: { category?: string } };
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
        errorCode: mapManagerErrorCode(r.status, data?.error?.code, {
          failureCategory: data?.error?.last_failure?.category,
        }),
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
