import type { RouteId } from "../types";

export const GLOBAL_BANNER_SCOPES = ["login-modal"] as const;

export const ROUTE_BANNER_SCOPES: Record<RouteId, readonly string[]> = {
  translate: ["translate"],
  "local-models": ["local-models"],
  glossary: ["glossary"],
};
