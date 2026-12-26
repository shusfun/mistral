import { normalizeUiLang } from "@shared/design-system/errors";

export * from "@shared/design-system/format";

function isEnglish(lang?: string | null): boolean {
  return normalizeUiLang(lang) === "en";
}

function unknownText(lang?: string | null): string {
  return isEnglish(lang) ? "Unknown" : "未知";
}

const BACKEND_LABELS: Record<string, string> = {
  cpu: "CPU",
  cuda: "CUDA",
  vulkan: "Vulkan",
  metal: "Metal",
};

export function humanizeBackend(
  backend: string | null | undefined,
  resolved?: string | null,
  lang?: string | null,
): string {
  const raw = (backend ?? "").trim();
  if (!raw) return unknownText(lang);
  const key = raw.toLowerCase();
  if (key === "auto") {
    const resRaw = (resolved ?? "").trim();
    if (!resRaw) return isEnglish(lang) ? "Auto" : "自动";
    const resLabel = BACKEND_LABELS[resRaw.toLowerCase()] ?? resRaw;
    return isEnglish(lang)
      ? `Auto (currently ${resLabel})`
      : `自动（当前 ${resLabel}）`;
  }
  return BACKEND_LABELS[key] ?? raw;
}

const CHANNEL_KIND_MAP: Record<string, { zh: string; en: string }> = {
  local: { zh: "本地模型", en: "Local model" },
  cloud: { zh: "云端", en: "Cloud" },
  llm: { zh: "云端", en: "Cloud" },
  openai: { zh: "云端", en: "Cloud" },
  openai_chat: { zh: "云端", en: "Cloud" },
  openai_responses: { zh: "云端", en: "Cloud" },
  anthropic: { zh: "云端", en: "Cloud" },
  gemini: { zh: "云端", en: "Cloud" },
  deepl: { zh: "DeepL", en: "DeepL" },
  none: { zh: "无", en: "None" },
  cache: { zh: "缓存命中", en: "Cache hit" },
  "cache-template": { zh: "缓存（模板）", en: "Cache (template)" },
  term: { zh: "保留原文", en: "Kept original" },
  verbatim: { zh: "代码块原样", en: "Code kept" },
};

export function humanizeChannelKind(
  kind: string | null | undefined,
  lang?: string | null,
): string {
  const raw = (kind ?? "").trim();
  if (!raw) return unknownText(lang);
  const entry = CHANNEL_KIND_MAP[raw.toLowerCase()];
  if (!entry) return raw;
  return isEnglish(lang) ? entry.en : entry.zh;
}

const PLATFORM_MAP: Record<string, { zh: string; en: string }> = {
  "windows/amd64": { zh: "Windows · x64", en: "Windows · x64" },
  "windows/arm64": { zh: "Windows · ARM64", en: "Windows · ARM64" },
  "darwin/arm64": { zh: "macOS · Apple 芯片", en: "macOS · Apple silicon" },
  "darwin/amd64": { zh: "macOS · Intel", en: "macOS · Intel" },
  "linux/amd64": { zh: "Linux · x64", en: "Linux · x64" },
  "linux/arm64": { zh: "Linux · ARM64", en: "Linux · ARM64" },
};

export function humanizePlatform(
  platform: string | null | undefined,
  lang?: string | null,
): string {
  const raw = (platform ?? "").trim();
  if (!raw) return unknownText(lang);
  const entry = PLATFORM_MAP[raw.toLowerCase()];
  if (!entry) return raw;
  return isEnglish(lang) ? entry.en : entry.zh;
}
