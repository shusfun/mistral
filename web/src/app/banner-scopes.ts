import type { RouteId } from "../types";

export const GLOBAL_BANNER_SCOPES = ["lang-modal", "login-modal", "pairing-dialog"] as const;

export const ROUTE_BANNER_SCOPES: Record<RouteId, readonly string[]> = {
  overview: ["overview"],
  translate: ["translate"],
  channels: ["channels"],
  "local-models": ["models", "deployments", "dep-editor", "device", "local-models", "lm-runtime"],
  glossary: ["glossary", "glossary-curate", "glossary-revisions", "glossary-packs"],
  connection: ["connection"],
  cache: ["cache"],
  tasks: ["activity", "tasks", "tasks-logs"],
  settings: [
    "updates",
    "updates-check",
    "updates-translate",
    "updates-prefs",
    "updates-storage",
    "updates-danger",
  ],
};
