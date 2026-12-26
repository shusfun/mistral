import { newTrace } from "../trace";
import type { Trace } from "../types";
import type { PageUiLang } from "./errors-lite";
import { describeOrigin, type OriginText, type TranslationOrigin } from "./origin";
import {
  originalUnitText,
  type Unit,
  type UpdateProgressFn,
} from "./content-helpers";

export interface HoverControllerDeps {
  overlay: {
    getLang(): PageUiLang;
    showHoverCard(params: {
      rect: DOMRect;
      pointerY?: number;
      source?: string;
      origin?: OriginText;
      onRevise?: () => void;
    }): void;
    hideHoverCard(force?: boolean): void;
    showRevisionEditor(params: {
      rect: DOMRect;
      source: string;
      initialTranslation: string;
      onSaved?: (newVal: string) => void;
    }): void;
  };
  allUnits: Set<Unit>;
  getUnitsByElement: () => WeakMap<Element, Unit[]>;
  getTrace: () => Trace | undefined;
  renderUnit: (
    unit: Unit,
    value: string | null | undefined,
    version: number,
    t: Trace,
    origin?: TranslationOrigin,
  ) => boolean;
  updateProgress: UpdateProgressFn;
}

export function attachHoverController(deps: HoverControllerDeps) {
  let lastContextUnit: Unit | undefined;
  let lastContextRect: DOMRect | undefined;
  let hoverUnit: Unit | undefined;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;

  function findTranslatedUnitAt(target: EventTarget | null): Unit | undefined {
    const unitsByElement = deps.getUnitsByElement();
    let el =
      target instanceof Element
        ? target
        : (target as Node | null)?.parentElement;
    while (el && el !== document.body) {
      if (
        el instanceof HTMLElement &&
        el.dataset.qingyi === "translation" &&
        el.parentElement
      ) {
        el = el.parentElement;
      }
      const list = unitsByElement.get(el);
      const found = list?.find(
        (u) => u.kind !== "attribute" && u.translation !== undefined,
      );
      if (found) return found;
      el = el.parentElement;
    }
    return undefined;
  }

  document.addEventListener(
    "contextmenu",
    (e) => {
      const u = findTranslatedUnitAt(e.target);
      lastContextUnit = u;
      lastContextRect = u ? u.el.getBoundingClientRect() : undefined;
    },
    true,
  );

  function showHoverFor(unit: Unit, pointerY: number) {
    if (!unit.translation || !unit.isConnected()) return;
    const anchor = unit.annotation || unit.el;
    deps.overlay.showHoverCard({
      rect: anchor.getBoundingClientRect(),
      pointerY,
      source: unit.annotation ? undefined : originalUnitText(unit),
      origin: describeOrigin(unit.origin, deps.overlay.getLang()),
      onRevise: () =>
        deps.overlay.showRevisionEditor({
          rect: unit.el.getBoundingClientRect(),
          source: unit.source,
          initialTranslation: unit.translation!,
          onSaved: (newVal) => {
            deps.renderUnit(
              unit,
              newVal,
              unit.version,
              deps.getTrace() || newTrace(),
              { kind: "revision" },
            );
          },
        }),
    });
  }

  document.addEventListener(
    "pointerover",
    (e) => {
      if (e.pointerType !== "mouse" || e.buttons !== 0 || !deps.allUnits.size) {
        return;
      }
      const target = e.target as Element | null;
      // Bilingual: only the translation line opens details, so reading the original stays quiet.
      const inAnnotation = target?.closest?.('[data-qingyi="translation"]');
      const found = findTranslatedUnitAt(target);
      const unit =
        found && (found.annotation ? inAnnotation === found.annotation : true)
          ? found
          : undefined;
      if (unit === hoverUnit) return;
      hoverUnit = unit;
      clearTimeout(hoverTimer);
      if (!unit) {
        hoverTimer = setTimeout(() => deps.overlay.hideHoverCard(), 220);
        return;
      }
      const y = e.clientY;
      hoverTimer = setTimeout(() => showHoverFor(unit, y), 480);
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    "focusin",
    (e) => {
      if (!deps.allUnits.size) return;
      const found = findTranslatedUnitAt(e.target);
      if (!found || !found.translation) return;
      clearTimeout(hoverTimer);
      hoverUnit = found;
      const r = found.el.getBoundingClientRect();
      showHoverFor(found, r.top);
    },
    true,
  );

  addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Escape") {
      clearTimeout(hoverTimer);
      hoverUnit = undefined;
      deps.overlay.hideHoverCard(true);
    }
  });

  addEventListener(
    "scroll",
    () => {
      clearTimeout(hoverTimer);
      hoverUnit = undefined;
      deps.overlay.hideHoverCard(true);
    },
    { capture: true, passive: true },
  );

  function openInlineRevisionForLastTarget() {
    const unit = lastContextUnit;
    if (!unit || !unit.translation) {
      const isEn = deps.overlay.getLang() === "en";
      deps.updateProgress(
        isEn
          ? "Right-click a translated paragraph first"
          : "请先在已翻译的段落上点击右键选择“修正此译文”",
        "",
        "neutral",
        true,
      );
      return;
    }
    const rect = lastContextRect || unit.el.getBoundingClientRect();
    deps.overlay.showRevisionEditor({
      rect,
      source: unit.source,
      initialTranslation: unit.translation,
      onSaved: (newVal) => {
        deps.renderUnit(
          unit,
          newVal,
          unit.version,
          deps.getTrace() || newTrace(),
          { kind: "revision" },
        );
      },
    });
  }

  return {
    hasLastContextUnit: () => Boolean(lastContextUnit),
    openInlineRevisionForLastTarget,
  };
}
