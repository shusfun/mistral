export interface UpdateCheckView {
  available: boolean;
  current?: string;
  notes?: string;
  manifest?: { version: string; notes?: string };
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
