export interface ManagerErrorOptions {
  isHeartbeat?: boolean;
  failureCategory?: string;
}

export function mapFailureCategory(category?: string): string | undefined {
  switch (category) {
    case "out_of_memory":
      return "ENGINE_OUT_OF_MEMORY";
    case "driver_too_old":
      return "ENGINE_DRIVER_TOO_OLD";
    case "model_corrupt":
      return "ENGINE_MODEL_CORRUPT";
    case "port_conflict":
      return "ENGINE_PORT_CONFLICT";
    default:
      return undefined;
  }
}

// Map business error codes returned by HTTP responses or NDJSON stream events (contract C1).
export function mapBusinessErrorCode(bodyCode?: string): string | undefined {
  if (!bodyCode) return undefined;
  const code = bodyCode.trim();
  if (!code) return undefined;
  if (code === "invalid_token") return "MANAGER_UNPAIRED";
  if (code === "origin_rejected") return "origin_rejected";
  if (code === "manager_updating") return "MANAGER_UPDATING";
  if (code === "DAILY_QUOTA_REACHED") return "DAILY_QUOTA_REACHED";
  if (code === "cloud_not_configured" || code === "cloud_key_required") {
    return "KEY_REQUIRED";
  }
  if (code === "deepl_key_required") return "DEEPL_KEY_REQUIRED";
  if (code === "runtime_stopped") return "LOCAL_RUNTIME_STOPPED";
  if (code === "runtime_cooldown") return "LOCAL_RUNTIME_COOLDOWN";
  if (
    code === "install_engine_and_model_first" ||
    code === "model_not_installed"
  ) {
    return "LOCAL_MODEL_NOT_INSTALLED";
  }
  if (code === "INVALID_TRANSLATION") return "invalid_translation";
  return code;
}

export function mapManagerErrorCode(
  status: number,
  bodyCode?: string,
  options?: ManagerErrorOptions,
): string {
  // Always prioritize explicit business error codes before HTTP status fallbacks (E-04).
  const mapped = mapBusinessErrorCode(bodyCode);
  if (mapped === "LOCAL_RUNTIME_COOLDOWN") {
    return mapFailureCategory(options?.failureCategory) ?? mapped;
  }
  if (mapped) return mapped;

  const categoryCode = mapFailureCategory(options?.failureCategory);
  if (categoryCode) return categoryCode;

  // Only clear pairing on explicit invalid_token or heartbeat 401; ordinary 401/403 must not wipe pairing.
  if (options?.isHeartbeat && status === 401) {
    return "MANAGER_UNPAIRED";
  }
  return `LOCAL_HTTP_${status}`;
}
