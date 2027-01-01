import enMessages from "./en.json";
import zhMessages from "./zh.json";

export type MessageKey = keyof typeof zhMessages;
export type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

const ZH: Record<string, string> = zhMessages;
const EN: Record<string, string> = enMessages;

export function createTranslator(locale: string | undefined): TranslateFn {
  const isEn = typeof locale === "string" && locale.toLowerCase().startsWith("en");
  const primary = isEn ? EN : ZH;
  return (key: MessageKey, params?: Record<string, string | number>): string => {
    const template = primary[key] ?? ZH[key] ?? String(key);
    if (!params) return template;
    return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name: string) => {
      const value = params[name];
      return value === undefined ? `{${name}}` : String(value);
    });
  };
}
