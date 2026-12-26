import type { TranslationLimits } from "./segments";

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
  status?: number;
  errorCode?: string;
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

export interface ShowManagerResult {
  ok: boolean;
  opened: "window" | "browser" | "none";
  reachable: boolean;
  errorCode?: string;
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
