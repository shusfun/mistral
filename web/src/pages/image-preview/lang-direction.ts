import sharedRules from "@shared/translation-rules.json";

function resolveLangLabel(code: string | null | undefined, isEn: boolean): string {
  if (typeof code !== "string") return "";
  const trimmed = code.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (lower === "auto" || lower === "*") return "";
  const primary = lower.split("-")[0];
  const exact = sharedRules.targetLanguages.find(
    (item) => item.code.toLowerCase() === lower,
  );
  const match =
    exact ??
    sharedRules.targetLanguages.find((item) => item.code.toLowerCase() === primary);
  if (match) return isEn ? match.enLabel : match.zhLabel;
  return trimmed;
}

export function formatPreviewLangDirection(
  source?: string | null,
  target?: string | null,
  uiLang: string = "zh-CN",
): string {
  const isEn = uiLang.trim().toLowerCase().startsWith("en");
  const srcLabel = resolveLangLabel(source, isEn);
  const tgtLabel = resolveLangLabel(target, isEn);
  if (srcLabel && tgtLabel) return `${srcLabel} → ${tgtLabel}`;
  if (tgtLabel) return `→ ${tgtLabel}`;
  if (srcLabel) return `${srcLabel} →`;
  return "";
}
