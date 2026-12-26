export interface UpdateCheckView {
  available: boolean;
  current?: string;
  notes?: string;
  manifest?: { version: string; notes?: string };
}

export interface ServerIdentity {
  instance?: string | null;
  version?: string | null;
}

export function normalizeVersion(v?: string | null): string {
  const trimmed = (v || "").trim();
  if (!trimmed) return "";
  return trimmed.replace(/^v+/i, "");
}

export function formatVersionLabel(v?: string | null): string {
  const norm = normalizeVersion(v);
  return norm ? `v${norm}` : "";
}

/**
 * 比较当前页面基准身份与最新状态帧。
 * 首次加载（baseline 为空）不触发刷新；仅当 instance 或归一化后的 version 变化时返回 true。
 */
export function shouldReloadForServerIdentity(
  baseline: ServerIdentity | null | undefined,
  next: ServerIdentity | null | undefined,
): boolean {
  if (!baseline || !next) return false;
  const baseInst = (baseline.instance || "").trim();
  const nextInst = (next.instance || "").trim();
  if (baseInst && nextInst && baseInst !== nextInst) return true;
  const baseVer = normalizeVersion(baseline.version);
  const nextVer = normalizeVersion(next.version);
  if (baseVer && nextVer && baseVer !== nextVer) return true;
  return false;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function parseUpdateCheck(value: unknown): UpdateCheckView {
  if (!record(value) || typeof value.available !== "boolean") throw new Error("update_response_invalid");
  const current = typeof value.current === "string" ? value.current : undefined;
  const topNotes = typeof value.notes === "string" ? value.notes : undefined;
  if (!value.available) return { available: false, current, notes: topNotes };
  const manifest = value.manifest;
  if (!record(manifest) || typeof manifest.version !== "string" || !/^v?\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(manifest.version)) throw new Error("update_response_invalid");
  const manifestNotes = typeof manifest.notes === "string" ? manifest.notes : undefined;
  const notes = manifestNotes || topNotes;
  return { available: true, current, notes, manifest: { version: manifest.version, notes } };
}
