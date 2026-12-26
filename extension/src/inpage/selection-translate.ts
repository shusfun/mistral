import { rebuildParagraphs } from "@shared/paragraph-rebuild";
import { newTrace } from "../trace";
import { resolvePageError as resolveError } from "./errors-lite";
import type { PageUiLang } from "./errors-lite";
import {
  describeOrigin,
  originFromLookupSource,
  originFromSegment,
  type OriginText,
  type TranslationOrigin,
} from "./origin";
import type { SendFn } from "./content-helpers";

interface SelectionOverlay {
  getLang(): PageUiLang;
  showSelectionPopover(params: {
    rect: DOMRect;
    source: string;
    translation?: string;
    error?: string;
    loading?: boolean;
    origin?: OriginText;
    hasLineBreaks: boolean;
    preserveLineBreaks: boolean;
    canSaveRevision: boolean;
    onTogglePreserveLines: (next: boolean) => void;
    onRetranslateSource: (edited: string) => void;
  }): void;
}

export function createSelectionTranslator(
  overlay: SelectionOverlay,
  send: SendFn,
) {
  async function runSelectionSession(sessionState: {
    rawText: string;
    customText?: string;
    preserveLineBreaks: boolean;
    rect: DOMRect;
  }) {
    const baseInput =
      sessionState.customText !== undefined
        ? sessionState.customText
        : sessionState.rawText;
    const rebuilt = rebuildParagraphs(baseInput, {
      preserveLineBreaks: sessionState.preserveLineBreaks,
    });
    const items = rebuilt.filter((p) => p.merged.length > 0);
    if (!items.length) return;

    const sources = items.map((p) => p.merged);
    const lookupIndices: number[] = [];
    const outTexts: string[] = new Array(items.length).fill("");
    items.forEach((p, idx) => {
      if (p.verbatim) {
        outTexts[idx] = p.merged;
      } else {
        lookupIndices.push(idx);
      }
    });

    const joinedSource = sources.join(
      sessionState.preserveLineBreaks ? "\n" : "\n\n",
    );
    const joiner = sessionState.preserveLineBreaks ? "\n" : "\n\n";
    const hasLineBreaks = /\r|\n/.test(sessionState.rawText);

    const commonCallbacks = {
      hasLineBreaks,
      preserveLineBreaks: sessionState.preserveLineBreaks,
      canSaveRevision: items.length === 1 && lookupIndices.length === 1,
      onTogglePreserveLines: (next: boolean) => {
        void runSelectionSession({
          ...sessionState,
          customText: undefined,
          preserveLineBreaks: next,
        });
      },
      onRetranslateSource: (edited: string) => {
        void runSelectionSession({
          ...sessionState,
          customText: edited,
        });
      },
    };

    if (lookupIndices.length === 0) {
      overlay.showSelectionPopover({
        rect: sessionState.rect,
        source: joinedSource,
        translation: outTexts.join(joiner),
        origin: describeOrigin({ kind: "verbatim" }, overlay.getLang()),
        ...commonCallbacks,
      });
      return;
    }

    overlay.showSelectionPopover({
      rect: sessionState.rect,
      source: joinedSource,
      loading: true,
      ...commonCallbacks,
    });

    const t = newTrace();
    try {
      const srcLang = document.documentElement.lang || "auto";
      const lookupSources = lookupIndices.map((idx) => items[idx].merged);
      const cached = await send("LOOKUP", {
        sources: lookupSources,
        sourceLang: srcLang,
        trace: t,
      });
      const missingIdx: number[] = [];
      let usedOrigin: TranslationOrigin = originFromLookupSource(
        cached.sources?.find((x: string) => x && x !== "miss"),
      );

      lookupIndices.forEach((origIdx, k) => {
        const hit = cached.translations?.[k];
        if (hit) {
          outTexts[origIdx] = hit;
        } else {
          missingIdx.push(origIdx);
        }
      });

      let partialFailed = 0;
      if (missingIdx.length > 0) {
        const res = await send("TRANSLATE", {
          sources: missingIdx.map((i) => items[i].merged),
          sourceLang: srcLang,
          priority: 0,
          trace: t,
        });
        missingIdx.forEach((origIdx, j) => {
          const tr = res.translations?.[j];
          if (!tr) {
            partialFailed++;
            const segErr = resolveError(
              res.errors?.[j] || "translation_failed",
              overlay.getLang(),
            );
            outTexts[origIdx] =
              overlay.getLang() === "en"
                ? `[Failed: ${segErr.message}]`
                : `[未译出：${segErr.message}]`;
            return;
          }
          outTexts[origIdx] = tr;
          usedOrigin = originFromSegment({
            channel: res.channels?.[j],
            source_kind: res.sourceKinds?.[j],
            route_id: res.routes?.[j]?.id,
            route_label: res.routes?.[j]?.label,
            model: res.routes?.[j]?.model,
          });
        });
        if (partialFailed === lookupIndices.length) {
          throw new Error(res.errors?.find(Boolean) || "translation_failed");
        }
      }

      overlay.showSelectionPopover({
        rect: sessionState.rect,
        source: joinedSource,
        translation: outTexts.join(joiner),
        origin: describeOrigin(usedOrigin, overlay.getLang()),
        ...commonCallbacks,
      });
    } catch (err) {
      const resolved = resolveError(err, overlay.getLang());
      overlay.showSelectionPopover({
        rect: sessionState.rect,
        source: joinedSource,
        error: resolved.message,
        ...commonCallbacks,
      });
    }
  }

  return async function handleSelectionTranslate() {
    const sel = window.getSelection();
    const rawText = sel?.toString().trim() || "";
    if (!rawText || !sel || sel.rangeCount === 0) return;
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    await runSelectionSession({
      rawText,
      preserveLineBreaks: false,
      rect,
    });
  };
}
