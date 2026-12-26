import type { TextPart } from "../dom-collect";
import { displaySource, type TranslationOrigin } from "./origin";

export type Unit = {
  kind: "element" | "inline-run" | "attribute";
  key: string;
  el: Element;
  anchorNode?: Node;
  attrName?: string;
  originalAttr?: string;
  parts: TextPart[];
  source: string;
  translation?: string;
  showingOriginal?: boolean;
  annotation?: HTMLElement;
  // Presentation only: pending placeholder or error dot at the end of the paragraph.
  mark?: HTMLElement;
  origin?: TranslationOrigin;
  errorCode?: string;
  priority: 0 | 1 | 2;
  dispatched: boolean;
  queued?: { streamId: string; index: number; priority: number };
  failed?: boolean;
  disconnectRetries?: number;
  lookupRetries?: number;
  version: number;
  isConnected(): boolean;
};

export type SendFn = (
  type: string,
  payload?: Record<string, unknown>,
) => Promise<any>;

export type UpdateProgressFn = (
  statusText?: string,
  hintText?: string,
  tone?: "neutral" | "warning" | "error",
  forceShow?: boolean,
  actionLabel?: string,
  onAction?: () => void,
) => void;

export function getShadowRootAny(
  el: Element,
  overlayHost: Element,
): ShadowRoot | null {
  if (el === overlayHost) return null;
  if (el instanceof HTMLElement && chrome.dom?.openOrClosedShadowRoot) {
    try {
      return chrome.dom.openOrClosedShadowRoot(el);
    } catch {
      return el.shadowRoot;
    }
  }
  return el.shadowRoot;
}

export function applyTranslationStyleVars(styleCfg: any) {
  const rootStyle = document.documentElement?.style;
  if (!rootStyle) return;
  if (!styleCfg || typeof styleCfg !== "object") {
    rootStyle.removeProperty("--qingyi-translation-gap");
    rootStyle.removeProperty("--qingyi-translation-stroke");
    rootStyle.removeProperty("--qingyi-translation-inset");
    rootStyle.removeProperty("--qingyi-translation-opacity");
    return;
  }
  if (styleCfg.gapPx !== undefined) {
    rootStyle.setProperty(
      "--qingyi-translation-gap",
      `${Number(styleCfg.gapPx) || 4}px`,
    );
  }
  if (styleCfg.strokePx !== undefined) {
    rootStyle.setProperty(
      "--qingyi-translation-stroke",
      `${Number(styleCfg.strokePx) || 0}px`,
    );
  }
  if (styleCfg.insetPx !== undefined) {
    rootStyle.setProperty(
      "--qingyi-translation-inset",
      `${Number(styleCfg.insetPx) || 8}px`,
    );
  }
  if (styleCfg.opacity !== undefined) {
    rootStyle.setProperty(
      "--qingyi-translation-opacity",
      String(styleCfg.opacity),
    );
  }
}

export function originalUnitText(unit: Unit): string {
  const joined = unit.parts.map((p) => p.original).join("");
  return displaySource(joined || unit.source);
}

export function wakingNoticeCopy(isEn: boolean): {
  statusText: string;
  hintText: string;
} {
  return {
    statusText: isEn ? "Waking mistral…" : "正在唤醒 mistral…",
    hintText: isEn
      ? "Retrying automatically for up to 90 seconds"
      : "正在自动重试，最长等待 90 秒",
  };
}

export function stageProgressCopy(
  ev: { stage?: string; elapsed_ms?: number; estimated_ms?: number },
  isEn: boolean,
): { statusText: string; hintText: string } {
  const baseHint =
    ev.stage === "loading_weights"
      ? isEn
        ? "Reading GGUF / safetensors into device memory"
        : "正在载入模型权重至显存/内存"
      : "";
  const timingParts: string[] = [];
  if (typeof ev.elapsed_ms === "number" && ev.elapsed_ms >= 0) {
    timingParts.push(
      isEn
        ? `elapsed ${(ev.elapsed_ms / 1000).toFixed(1)}s`
        : `已等待 ${(ev.elapsed_ms / 1000).toFixed(1)}s`,
    );
  }
  if (typeof ev.estimated_ms === "number" && ev.estimated_ms > 0) {
    timingParts.push(
      isEn
        ? `est. ${(ev.estimated_ms / 1000).toFixed(0)}s`
        : `预计 ${(ev.estimated_ms / 1000).toFixed(0)}s`,
    );
  }
  return {
    statusText: isEn ? "Loading local model…" : "本地模型加载权重中…",
    hintText: [baseHint, timingParts.join(" · ")].filter(Boolean).join(" · "),
  };
}
