import { normalizeUiLang, resolveError, type UiLang } from "@shared/design-system/errors";
import { formatOperationKind } from "./operation-labels";
import type { OperationItem, RouteId, TempStorageReport } from "./types";
import { formatVersionLabel } from "./update-check";

export const VALID_ROUTE_IDS: ReadonlySet<RouteId> = new Set<RouteId>([
  "overview",
  "translate",
  "channels",
  "local-models",
  "glossary",
  "connection",
  "cache",
  "tasks",
  "settings",
]);

/** 对齐后端 TempStorageSummary（partial/staging/total_bytes）并兼容旧字段（files/bytes）。 */
export function normalizeTempStorage(
  raw?: TempStorageReport | Record<string, unknown> | null,
): { files: number; bytes: number } {
  if (!raw || typeof raw !== "object") {
    return { files: 0, bytes: 0 };
  }
  const r = raw as TempStorageReport;
  const partialCount =
    typeof r.partial_count === "number" && Number.isFinite(r.partial_count) && r.partial_count > 0
      ? Math.floor(r.partial_count)
      : 0;
  const stagingCount =
    typeof r.staging_count === "number" && Number.isFinite(r.staging_count) && r.staging_count > 0
      ? Math.floor(r.staging_count)
      : 0;
  const legacyFiles =
    typeof r.files === "number" && Number.isFinite(r.files) && r.files > 0
      ? Math.floor(r.files)
      : 0;
  const hasNewCounts = r.partial_count !== undefined || r.staging_count !== undefined;
  const files = hasNewCounts ? partialCount + stagingCount : legacyFiles;

  const totalBytes =
    typeof r.total_bytes === "number" && Number.isFinite(r.total_bytes) && r.total_bytes >= 0
      ? Math.floor(r.total_bytes)
      : undefined;
  const legacyBytes =
    typeof r.bytes === "number" && Number.isFinite(r.bytes) && r.bytes >= 0
      ? Math.floor(r.bytes)
      : 0;
  const bytes = totalBytes !== undefined ? totalBytes : legacyBytes;
  return { files, bytes };
}

export function sanitizeRouteId(raw?: string | null): RouteId | null {
  if (!raw || typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^[#/]+/, "");
  if (!cleaned) return null;
  if (VALID_ROUTE_IDS.has(cleaned as RouteId)) {
    return cleaned as RouteId;
  }
  return null;
}

/** 解析 URL hash 为规范路由与子路径。 */
export function parseHashRoute(hash: string): { route: RouteId; subPath: string } {
  const cleaned = (hash || "").replace(/^#/, "").split("?")[0].trim();
  if (!cleaned || cleaned.startsWith("exchange=")) {
    return { route: "overview", subPath: "" };
  }
  const [first, ...rest] = cleaned.split("/");
  const route = sanitizeRouteId(first) || "overview";
  let subPath = "";
  if (rest.length > 0) {
    const rawSub = rest.join("/");
    try {
      subPath = decodeURIComponent(rawSub);
    } catch {
      subPath = rawSub;
    }
  }
  return { route, subPath };
}

/**
 * 解析一次性免密登录 URL fragment（#exchange=<code>&route=<route>&ui=<instance>），
 * 仅允许白名单内的路由，非法值一律安全回退 #overview。
 */
export function resolveExchangeHash(
  rawHash: string,
): { code: string; nextHash: string } | null {
  const cleaned = (rawHash || "").replace(/^#/, "");
  if (!cleaned || !cleaned.includes("exchange=")) return null;
  const params = new URLSearchParams(cleaned);
  const code = params.get("exchange");
  if (!code) return null;

  const uiTarget = params.get("ui");
  if (uiTarget && uiTarget.trim()) {
    return { code, nextHash: `#local-models/instances/${encodeURIComponent(uiTarget.trim())}` };
  }
  const route = sanitizeRouteId(params.get("route"));
  return { code, nextHash: route ? `#${route}` : "#overview" };
}

/** 任务归属页面映射。 */
export function routeForOperation(
  op: Pick<OperationItem, "kind" | "source">,
): RouteId {
  switch (op.kind) {
    case "update":
      return "settings";
    case "install":
    case "import":
      return "local-models";
    case "prepare":
    case "start":
    case "stop":
    case "restart":
      return "local-models";
    case "ocr_install":
      return op.source === "translate" ? "translate" : "settings";
    case "glossary_curate":
      return "glossary";
    case "fallback_cpu":
      return "overview";
    default:
      return "overview";
  }
}

export const NON_RETRYABLE_UPDATE_ERRORS: ReadonlySet<string> = new Set([
  "already_current",
  "update_requires_installer",
  "update_repository_unconfigured",
  "update_key_unconfigured",
  "desktop_action_required",
  "update_asset_missing",
  "update_asset_invalid",
  "update_signature_invalid",
  "manifest_replay_rejected",
  "update_release_epoch_mismatch",
  "updater_unavailable",
  "macos_app_required",
  "update_in_progress",
  "update_not_ready",
  "update_digest_missing",
  "https_required",
  "version_invalid",
  "invalid_update_target",
  "invalid_update_executable",
  "update_link_rejected",
]);

/** 安装类任务里重试也不会成功的错误（缺的是发布资产或配置，不是网络抖动）。 */
export const NON_RETRYABLE_INSTALL_ERRORS: ReadonlySet<string> = new Set([
  "supplement_repository_required",
]);

export function isRetryableInstallError(error?: string | null): boolean {
  const code = (error || "").trim().split(":")[0];
  return !code || !NON_RETRYABLE_INSTALL_ERRORS.has(code);
}

export function isRetryableUpdateError(error?: string | null): boolean {
  if (!error) return true;
  const code = error.trim().split(":")[0];
  if (!code) return true;
  return !NON_RETRYABLE_UPDATE_ERRORS.has(code);
}

export type UpdateNextAction = "retry" | "check" | "download_installer" | "none";

export type UpdateCardView =
  | { kind: "none" }
  | { kind: "running"; op: OperationItem }
  | { kind: "pending_restart"; op: OperationItem; version: string }
  | { kind: "already_current"; version: string }
  | { kind: "available"; version: string }
  | { kind: "completed"; op: OperationItem }
  | {
      kind: "failed";
      op: OperationItem;
      retryable: boolean;
      nextAction: UpdateNextAction;
    };

export interface SelectUpdateCardInput {
  op?: OperationItem | null;
  check?: {
    available: boolean;
    version?: string;
    checkedAt: number;
  } | null;
  currentVersion?: string | null;
}

const CHECK_NEXT_ACTION_ERRORS = new Set([
  "update_asset_missing",
  "update_asset_invalid",
  "update_not_ready",
  "manifest_replay_rejected",
  "updater_unavailable",
]);

/**
 * 决定设置页「软件更新」区域展示哪张卡片及下一步动作。
 */
export function selectUpdateCard(input: SelectUpdateCardInput): UpdateCardView {
  const { op, check, currentVersion } = input;
  if (op?.state === "running") {
    return { kind: "running", op };
  }
  if (op?.state === "pending_restart") {
    return {
      kind: "pending_restart",
      op,
      version: formatVersionLabel(op.asset_id || check?.version),
    };
  }

  const opTime = op?.updated_at ? Date.parse(op.updated_at) : 0;
  const safeOpTime = Number.isFinite(opTime) ? opTime : 0;
  const checkNewer = Boolean(
    check && Number.isFinite(check.checkedAt) && (!op || check.checkedAt > safeOpTime),
  );

  if (checkNewer && check) {
    if (!check.available) {
      return {
        kind: "already_current",
        version: formatVersionLabel(check.version || currentVersion),
      };
    }
    return {
      kind: "available",
      version: formatVersionLabel(check.version),
    };
  }

  if (!op) {
    if (check?.available) {
      return { kind: "available", version: formatVersionLabel(check.version) };
    }
    if (check && !check.available) {
      return {
        kind: "already_current",
        version: formatVersionLabel(check.version || currentVersion),
      };
    }
    return { kind: "none" };
  }

  if (op.state === "success") {
    if (check?.available) {
      return { kind: "available", version: formatVersionLabel(check.version) };
    }
    if (op.step === "already_current") {
      return {
        kind: "already_current",
        version: formatVersionLabel(op.asset_id || currentVersion),
      };
    }
    return { kind: "completed", op };
  }

  // failed | interrupted | cancelled
  const code = (op.error || "").trim().split(":")[0];
  if (op.state === "failed" && code === "already_current") {
    return {
      kind: "already_current",
      version: formatVersionLabel(op.asset_id || currentVersion),
    };
  }
  const retryable = op.state === "failed" ? isRetryableUpdateError(op.error) : true;
  let nextAction: UpdateNextAction = "retry";
  if (code === "update_requires_installer") {
    nextAction = "download_installer";
  } else if (!retryable) {
    nextAction = CHECK_NEXT_ACTION_ERRORS.has(code) ? "check" : "none";
  }
  return {
    kind: "failed",
    op,
    retryable,
    nextAction,
  };
}

export function canRetryOperation(
  op: Pick<OperationItem, "kind" | "state" | "error" | "step">,
): boolean {
  if (
    op.state !== "failed" &&
    op.state !== "cancelled" &&
    op.state !== "interrupted"
  ) {
    return false;
  }
  if (op.kind === "update") {
    if (op.step === "already_current") return false;
    return op.state === "failed" ? isRetryableUpdateError(op.error) : true;
  }
  if ((op.kind === "install" || op.kind === "ocr_install") && op.state === "failed") {
    return isRetryableInstallError(op.error);
  }
  return (
    op.kind === "prepare" ||
    op.kind === "install" ||
    op.kind === "fallback_cpu" ||
    op.kind === "ocr_install"
  );
}

const EXCLUSIVE_SHARED_KINDS = new Set([
  "install",
  "ocr_install",
  "update",
  "fallback_cpu",
  "import",
]);

/**
 * 与后端 internal/app/task_lock.go 和 prepare.go 的互斥规则对齐，
 * 返回当前真正会冲突的运行中任务，避免一个任务跑着时禁用所有无关历史任务重试。
 */
export function findConflictingRunningOp(
  op: Pick<OperationItem, "id" | "kind" | "deployment_id">,
  ops: readonly OperationItem[] | undefined | null,
): OperationItem | undefined {
  if (!ops?.length) return undefined;
  for (const running of ops) {
    if (running.state !== "running") continue;
    if (running.id && op.id && running.id === op.id) continue;
    if (op.kind === "update") {
      return running;
    }
    if (op.kind === "prepare") {
      if (
        running.kind === "prepare" &&
        running.deployment_id === op.deployment_id
      ) {
        return running;
      }
      continue;
    }
    if (
      op.kind === "install" ||
      op.kind === "ocr_install" ||
      op.kind === "fallback_cpu"
    ) {
      if (EXCLUSIVE_SHARED_KINDS.has(running.kind)) {
        return running;
      }
    }
  }
  return undefined;
}

export function formatConflictMessage(
  conflictKind?: string | null,
  lang?: string | null,
): string {
  const uiLang = normalizeUiLang(lang);
  const en = uiLang === "en";
  if (!conflictKind) {
    return en
      ? "Another installation task is currently running. Please wait until it finishes."
      : "另一项安装或更新任务正在进行，请完成后再试。";
  }
  const kindLabel = formatOperationKind(conflictKind, uiLang);
  return en
    ? `Currently running: ${kindLabel}. Please try again after it finishes.`
    : `正在${kindLabel}，完成后再试。`;
}

export interface ConflictErrorLike {
  message?: string;
  conflictKind?: string;
  conflictId?: string;
}

/**
 * 统一解析长任务触发报错；409 installation_in_progress 携带 conflict_kind 时返回人话说明。
 */
export function resolveTaskTriggerError(
  err: unknown,
  lang: UiLang,
): { message: string; detail?: string; cancelled: boolean } {
  const candidate = err as ConflictErrorLike | null | undefined;
  if (candidate && candidate.message === "installation_in_progress") {
    return {
      message: formatConflictMessage(candidate.conflictKind, lang),
      detail: candidate.conflictId
        ? `${candidate.conflictKind || "task"}:${candidate.conflictId}`
        : undefined,
      cancelled: false,
    };
  }
  const resolved = resolveError(err, lang);
  return {
    message: resolved.message,
    detail:
      resolved.raw && resolved.raw !== resolved.message
        ? resolved.raw
        : undefined,
    cancelled: resolved.isCancelled,
  };
}
