import { normalizeUiLang } from "@shared/design-system/errors";

export const QUANT_MAP: readonly { re: RegExp; zh: string; en: string }[] = [
  { re: /[-_.]q2[_-]?k(?:[_-]?[sml])?\b/i, zh: "2 位量化", en: "2-bit" },
  { re: /[-_.]q3[_-]?k(?:[_-]?[sml])?\b/i, zh: "3 位量化", en: "3-bit" },
  { re: /[-_.]q4[_-]?k(?:[_-]?[sml])?\b|[-_.]q4[_-]?0\b/i, zh: "4 位量化", en: "4-bit" },
  { re: /[-_.]q5[_-]?k(?:[_-]?[sml])?\b|[-_.]q5[_-]?0\b/i, zh: "5 位量化", en: "5-bit" },
  { re: /[-_.]q6[_-]?k\b/i, zh: "6 位量化", en: "6-bit" },
  { re: /[-_.]q8[_-]?0\b|[-_.]q8[_-]?k\b/i, zh: "8 位量化", en: "8-bit" },
  { re: /[-_.]f16\b|[-_.]fp16\b/i, zh: "16 位浮点", en: "FP16" },
  { re: /[-_.]bf16\b/i, zh: "BF16", en: "BF16" },
];

/** 从模型文件名/ID 解析量化位数并转成人话；解析不出时去掉 .gguf 扩展名返回。 */
export function humanizeModelName(
  rawId: string | undefined | null,
  lang?: string | null,
): string {
  const en = normalizeUiLang(lang) === "en";
  const raw = (rawId || "").trim();
  if (!raw) return en ? "Unknown model" : "未知模型";
  const withoutExt = raw.replace(/\.gguf$/i, "").trim();
  if (!withoutExt) return en ? "Unknown model" : "未知模型";
  for (const item of QUANT_MAP) {
    if (item.re.test(withoutExt)) {
      const base = withoutExt.replace(item.re, "").replace(/[-_.]+$/, "").trim();
      if (!base) return withoutExt;
      return en ? `${base} (${item.en})` : `${base}（${item.zh}）`;
    }
  }
  return withoutExt;
}
