import { PLACEHOLDER_PATTERN_SOURCE } from "./model-profile";

export type Outcome =
  | "started"
  | "success"
  | "failed"
  | "cancelled"
  | "paused"
  | "fallback"
  | "complete";

export interface Trace {
  traceId: string;
  operationId: string;
  sessionId?: string;
  batchId?: string;
  spanId: string;
  parentSpanId?: string;
}

export interface TraceEvent extends Trace {
  time: number;
  event: string;
  phase: string;
  outcome: Outcome;
  durationMs?: number;
  queueMs?: number;
  status?: number;
  requestId?: string;
  providerRequestId?: string;
  attempt?: number;
  items?: number;
  chars?: number;
  hits?: number;
  bytes?: number;
  compressedBytes?: number;
  reason?: string;
  resourceId?: string;
  source?: string;
}

export interface SiteRule {
  mode?: "auto" | "never" | "default";
  display?: "chinese" | "bilingual";
  routing?: "local-first" | "local-only" | "cloud-only";
  model?: string;
  sourceLang?: string;
  targetLang?: string;
  skipSelector?: string;
  articleOnly?: boolean;
}

export interface TranslationStyleConfig {
  preset?: "default" | "quote" | "soft" | "underline" | "custom";
  opacity?: number;
  gapPx?: number;
  strokePx?: number;
  insetPx?: number;
}

export interface Config {
  localUrl: string;
  mode: "chinese" | "bilingual";
  targetLang: string;
  translateAttributes: boolean;
}

export const MiB = 1024 * 1024;
export const CONFIG_KEY = "qingyi.reading.v4";
export const AUTH_KEY = "qingyi.manager.auth";

declare const __MISTRAL_DEV_MANAGER_URL__: string | undefined;

export const DEFAULT_LOCAL_URL =
  typeof __MISTRAL_DEV_MANAGER_URL__ !== "undefined" &&
  __MISTRAL_DEV_MANAGER_URL__
    ? __MISTRAL_DEV_MANAGER_URL__
    : "http://127.0.0.1:19820";

export const DEFAULTS: Config = {
  localUrl: DEFAULT_LOCAL_URL,
  mode: "chinese",
  targetLang: "zh-CN",
  translateAttributes: true,
};

export const encoder = new TextEncoder();

export async function sha256(value: string | Uint8Array): Promise<string> {
  const data = typeof value === "string" ? encoder.encode(value) : value;
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

export function requireValue(
  condition: unknown,
  code: string,
): asserts condition {
  if (!condition) throw new Error(code);
}

export function normalizeSource(value: string): string {
  return value.normalize("NFC").replace(/\r\n?/g, "\n").trim();
}

export function normalizeLang(raw?: string | null): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "auto";
  if (trimmed === "*" || trimmed.toLowerCase() === "auto") {
    return trimmed === "*" ? "*" : "auto";
  }
  const lower = trimmed.replace(/_/g, "-").toLowerCase();
  if (lower.startsWith("zh")) {
    if (
      lower.includes("tw") ||
      lower.includes("hk") ||
      lower.includes("mo") ||
      lower.includes("hant")
    ) {
      return "zh-TW";
    }
    return "zh-CN";
  }
  const primary = lower.split("-")[0];
  return /^[a-z]{2,3}$/.test(primary) ? primary : trimmed;
}

export function normalizeLocalOriginUrl(value: string): string {
  const trimmed = (value || "").trim().replace(/\/+$/, "");
  return trimmed.replace(/\/v1$/i, "");
}

export function configFrom(
  raw: Partial<Config> = {},
  previous = DEFAULTS,
): Config {
  requireValue(raw && typeof raw === "object", "INVALID_CONFIG");
  const localUrl = normalizeLocalOriginUrl(
    raw.localUrl ?? previous.localUrl ?? DEFAULTS.localUrl,
  );
  let parsed: URL;
  try {
    parsed = new URL(localUrl);
  } catch {
    throw new Error("INVALID_LOCAL_ENDPOINT");
  }
  requireValue(parsed.hostname !== "[::1]", "IPV6_LOCALHOST_UNSUPPORTED");
  requireValue(
    ["localhost", "127.0.0.1"].includes(parsed.hostname) &&
      ["http:", "https:"].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash &&
      parsed.pathname === "/",
    "INVALID_LOCAL_ENDPOINT",
  );
  const mode = raw.mode ?? previous.mode ?? "chinese";
  requireValue(["chinese", "bilingual"].includes(mode), "INVALID_DISPLAY");
  const tl = normalizeLang(raw.targetLang ?? previous.targetLang ?? "zh-CN");
  const targetLang = tl === "auto" || tl === "*" ? "zh-CN" : tl;
  const translateAttributes =
    raw.translateAttributes ?? previous.translateAttributes ?? true;

  return {
    localUrl,
    mode,
    targetLang,
    translateAttributes: Boolean(translateAttributes),
  };
}

export function publicConfig(c: Config): Config {
  return { ...c };
}

const placeholderRegex = () => new RegExp(PLACEHOLDER_PATTERN_SOURCE, "g");

export function orderedPlaceholders(s: string): string[] {
  return s.match(placeholderRegex()) || [];
}

export function placeholders(s: string): string[] {
  return [...orderedPlaceholders(s)].sort();
}

export function extractTokenSlices(
  tokens: string[],
  value: string,
): { token: string; text: string }[] | null {
  if (tokens.length === 1 && tokens[0] === "") {
    return [{ token: "", text: value }];
  }
  const matches = [...value.matchAll(/__QY\d+__/g)];
  if (matches.length !== tokens.length) return null;
  const expected = [...tokens].sort();
  const actual = matches.map((m) => m[0]).sort();
  if (expected.some((tok, i) => tok !== actual[i])) return null;
  return matches.map((m, i) => {
    const token = m[0];
    const start = m.index! + token.length;
    const end = i + 1 < matches.length ? matches[i + 1].index : undefined;
    return { token, text: value.slice(start, end) };
  });
}

export function mapTranslationByTokens(
  tokens: string[],
  value: string,
): Map<string, string> | null {
  const entries = extractTokenSlices(tokens, value);
  if (!entries) return null;
  const out = new Map<string, string>();
  for (const entry of entries) {
    out.set(entry.token, entry.text);
  }
  return out;
}

export function validTranslation(
  source: string,
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length < Math.max(4000, source.length * 12) &&
    JSON.stringify(placeholders(source)) ===
      JSON.stringify(placeholders(value))
  );
}
