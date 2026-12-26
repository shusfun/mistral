export function mapManagerErrorCode(
  status: number,
  bodyCode?: string,
  failureCategory?: string,
): string {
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
  if (bodyCode === "runtime_cooldown") {
    switch (failureCategory) {
      case "out_of_memory":
        return "ENGINE_OUT_OF_MEMORY";
      case "driver_too_old":
        return "ENGINE_DRIVER_TOO_OLD";
      case "model_corrupt":
        return "ENGINE_MODEL_CORRUPT";
      case "port_conflict":
        return "ENGINE_PORT_CONFLICT";
      default:
        return "LOCAL_RUNTIME_COOLDOWN";
    }
  }
  if (bodyCode === "install_engine_and_model_first" || bodyCode === "model_not_installed") {
    return "LOCAL_MODEL_NOT_INSTALLED";
  }
  switch (failureCategory) {
    case "out_of_memory":
      return "ENGINE_OUT_OF_MEMORY";
    case "driver_too_old":
      return "ENGINE_DRIVER_TOO_OLD";
    case "model_corrupt":
      return "ENGINE_MODEL_CORRUPT";
    case "port_conflict":
      return "ENGINE_PORT_CONFLICT";
  }
  if (bodyCode) return bodyCode;
  return `LOCAL_HTTP_${status}`;
}
