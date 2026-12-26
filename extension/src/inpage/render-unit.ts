import { INLINE_INTERACTIVE_TAGS } from "../dom-collect";
import {
  extractTokenSlices,
  normalizeLang,
  validTranslation,
  type Trace,
} from "../types";
import { childTrace } from "../trace";
import type { ByteLRU } from "../memory";
import {
  ANNOTATION_BLOCK_CSS,
  ANNOTATION_INLINE_CSS,
  ANNOTATION_RUN_CSS,
} from "./marks";
import type { TranslationOrigin } from "./origin";
import type { Unit } from "./content-helpers";

export interface RenderUnitDeps {
  getTargetLang: () => string;
  getMode: () => "chinese" | "bilingual";
  memKeyFor: (source: string) => string;
  pageMemory: ByteLRU<string>;
  originMemory: ByteLRU<TranslationOrigin>;
  clearMark: (unit: Unit) => void;
  markUnitFailed: (unit: Unit, code?: string) => void;
  onRenderedNew: () => void;
  onClearedFailed: () => void;
  emit: (
    t: Trace | undefined,
    event: string,
    fields?: Record<string, unknown>,
  ) => void;
}

export function renderUnitWithDeps(
  deps: RenderUnitDeps,
  unit: Unit,
  value: string | null | undefined,
  version: number,
  t: Trace,
  origin?: TranslationOrigin,
): boolean {
  const start = performance.now();
  if (
    unit.version !== version ||
    !unit.isConnected() ||
    (unit.kind !== "attribute" &&
      !unit.parts.every(
        (p) => unit.el.contains(p.node) && p.node.data === p.current,
      ))
  ) {
    return false;
  }

  if (!validTranslation(unit.source, value)) {
    deps.markUnitFailed(unit, "INVALID_TRANSLATION");
    return false;
  }

  const targetLangAttr = normalizeLang(deps.getTargetLang() || "zh-CN");
  const memKey = deps.memKeyFor(unit.source);
  deps.pageMemory.set(memKey, value, unit.source.length + value.length + 64);
  if (origin && origin.kind !== "memory") {
    deps.originMemory.set(memKey, origin, 128);
  }
  unit.origin =
    origin?.kind === "memory" ? deps.originMemory.get(memKey) || origin : origin;

  if (unit.kind === "attribute" && unit.attrName) {
    const cleanVal = value.replace(/__QY\d+__/g, "").trim();
    unit.el.setAttribute(unit.attrName, cleanVal);
    deps.clearMark(unit);
    if (unit.translation === undefined) deps.onRenderedNew();
    unit.translation = value;
    unit.failed = false;
    return true;
  }

  const tokens = unit.parts.map((p) => p.token);
  const slices = extractTokenSlices(tokens, value);
  if (!slices) {
    deps.markUnitFailed(unit, "INVALID_TRANSLATION");
    return false;
  }

  deps.clearMark(unit);
  unit.errorCode = undefined;
  unit.annotation?.remove();
  unit.annotation = undefined;
  if (unit.translation === undefined) deps.onRenderedNew();
  if (unit.failed) {
    unit.failed = false;
    deps.onClearedFailed();
  }
  unit.translation = value;
  unit.showingOriginal = false;

  if (deps.getMode() === "chinese") {
    // 按译文里的出现顺序依次填回各文本节点：语序调换时保证读起来的顺序正确，
    // 代价是行内样式可能落到相邻词上；按占位符名回填会把语义读反。
    unit.parts.forEach((p, i) => {
      const text = slices[i]?.text ?? "";
      p.current = text;
      p.node.data = text;
    });
    if (
      unit.el instanceof HTMLElement &&
      !unit.el.hasAttribute("data-qingyi-orig-lang")
    ) {
      unit.el.setAttribute(
        "data-qingyi-orig-lang",
        unit.el.getAttribute("lang") ?? "",
      );
      unit.el.setAttribute("lang", targetLangAttr);
    }
  } else {
    renderBilingualAnnotation(unit, value, targetLangAttr);
  }

  deps.emit(childTrace(t), "render.end", {
    outcome: "success",
    items: 1,
    durationMs: performance.now() - start,
  });
  return true;
}

function renderBilingualAnnotation(
  unit: Unit,
  value: string,
  targetLangAttr: string,
) {
  const cleanText = value.replace(/__QY\d+__/g, "").trim();
  const tag = unit.el.tagName;
  const isInlineControl =
    unit.kind === "inline-run" ||
    (INLINE_INTERACTIVE_TAGS.has(tag) &&
      (unit.source.length <= 42 ||
        tag === "A" ||
        tag === "BUTTON" ||
        tag === "LABEL"));

  // A segment the manager kept as written (terms, identifiers) needs no second copy under it.
  if (cleanText === unit.source.replace(/__QY\d+__/g, "").trim()) return;

  const annotation = document.createElement("span");
  annotation.dataset.qingyi = "translation";
  annotation.setAttribute("translate", "no");
  annotation.setAttribute("lang", targetLangAttr);

  const csDisplay = (() => {
    try {
      return getComputedStyle(unit.el).display;
    } catch {
      return "";
    }
  })();
  const isFlexOrGrid = /(^|-)flex$|(^|-)grid$/.test(csDisplay);

  if (
    isInlineControl &&
    unit.kind === "element" &&
    (tag === "BUTTON" || tag === "A") &&
    unit.source.length <= 28
  ) {
    annotation.style.cssText = ANNOTATION_INLINE_CSS;
    annotation.textContent = `· ${cleanText}`;
  } else if (unit.kind === "inline-run") {
    annotation.style.cssText = isFlexOrGrid
      ? ANNOTATION_INLINE_CSS
      : ANNOTATION_RUN_CSS;
    annotation.textContent = cleanText;
  } else if (isFlexOrGrid) {
    // Avoid disrupting flex/grid item alignment when the unit itself is a flex/grid container (E-05).
    annotation.style.cssText = csDisplay.includes("grid")
      ? ANNOTATION_BLOCK_CSS + "grid-column:1 / -1;"
      : ANNOTATION_INLINE_CSS;
    annotation.textContent = cleanText;
  } else {
    annotation.style.cssText = ANNOTATION_BLOCK_CSS;
    annotation.textContent = cleanText;
  }

  if (unit.kind === "inline-run" && isFlexOrGrid) {
    // Find the inline element wrapping the last text part so the flex/grid parent keeps its child count (E-05).
    const lastPartEl = unit.parts[unit.parts.length - 1]?.node.parentElement;
    let targetChild: Element | null = lastPartEl || null;
    while (targetChild && targetChild.parentNode !== unit.el) {
      targetChild = targetChild.parentElement;
    }
    if (targetChild) {
      targetChild.append(annotation);
    } else if (
      unit.anchorNode instanceof Element &&
      unit.anchorNode.parentNode === unit.el
    ) {
      unit.anchorNode.append(annotation);
    } else {
      unit.el.append(annotation);
    }
  } else if (
    unit.kind === "inline-run" &&
    unit.anchorNode?.parentNode === unit.el
  ) {
    unit.el.insertBefore(annotation, unit.anchorNode.nextSibling);
  } else {
    unit.el.append(annotation);
  }
  unit.annotation = annotation;
}
