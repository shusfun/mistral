// Inline marks placed at the end of a host paragraph: a quiet pending placeholder
// and a low-key error dot. Both carry data-qingyi so collectors and the mutation
// observer skip them, and neither inherits or leaks host page styles.

const MARK_TAG = "qingyi-mark";

// Reset whatever the host page applies to unknown elements, then size from the host text.
const HOST_RESET =
  "all:initial;font-size:inherit;line-height:inherit;color:inherit;";

// Zero-width box so inserting or removing the placeholder never reflows the line.
const PENDING_HOST =
  HOST_RESET +
  "display:inline-block;position:relative;width:0;height:1em;vertical-align:-0.12em;pointer-events:none;";

const PENDING_BAR =
  "all:initial;position:absolute;left:0.4em;top:50%;width:2.2em;height:0.42em;margin-top:-0.21em;border-radius:999px;" +
  "background:color-mix(in srgb, currentColor 16%, transparent);" +
  // Fades in only when the answer takes a moment, so cache hits never flash.
  "opacity:0;transition:opacity 180ms ease-out 360ms;";

export function createPendingMark(): HTMLElement {
  const mark = document.createElement(MARK_TAG);
  mark.dataset.qingyi = "pending";
  mark.setAttribute("translate", "no");
  mark.setAttribute("aria-hidden", "true");
  mark.style.cssText = PENDING_HOST;
  const bar = document.createElement(MARK_TAG);
  bar.style.cssText = PENDING_BAR;
  mark.append(bar);
  requestAnimationFrame(() => {
    if (bar.isConnected) bar.style.opacity = "1";
  });
  return mark;
}

const ERROR_CSS = `
:host { all: initial; display: inline-block; vertical-align: -0.1em; margin-inline-start: 0.3em; font-size: inherit; line-height: 1; color: inherit; }
button {
  all: initial;
  box-sizing: border-box;
  display: inline-grid;
  place-items: center;
  width: 1.1em;
  height: 1.1em;
  border-radius: 999px;
  cursor: pointer;
  color: color-mix(in srgb, #e5484d 78%, currentColor);
}
.dot {
  width: 0.4em;
  height: 0.4em;
  border-radius: 999px;
  background: currentColor;
  transition: transform 140ms cubic-bezier(0.2, 0.8, 0.2, 1);
}
button:hover { background: color-mix(in srgb, currentColor 12%, transparent); }
button:hover .dot, button:focus-visible .dot { transform: scale(1.35); }
button:active .dot { transform: scale(0.9); }
button:focus-visible { outline: 2px solid currentColor; outline-offset: 1px; }
@media (prefers-reduced-motion: reduce) { .dot { transition: none; } }
`;

export function createErrorMark(
  label: string,
  onActivate: (anchor: HTMLElement) => void,
): HTMLElement {
  const mark = document.createElement(MARK_TAG);
  mark.dataset.qingyi = "error";
  mark.setAttribute("translate", "no");
  mark.style.cssText = HOST_RESET + "display:inline-block;";
  const shadow = mark.attachShadow({ mode: "closed" });
  shadow.innerHTML = `<style>${ERROR_CSS}</style><button type="button"><span class="dot"></span></button>`;
  const button = shadow.querySelector("button")!;
  button.setAttribute("aria-label", label);
  button.title = label;
  const activate = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    onActivate(mark);
  };
  button.addEventListener("click", activate);
  // Host links or click handlers around the paragraph must not fire for the mark.
  mark.addEventListener("pointerdown", (e) => e.stopPropagation());
  return mark;
}

export function placeMark(
  mark: HTMLElement,
  el: Element,
  anchorNode?: Node,
  inlineRun = false,
) {
  if (inlineRun && anchorNode?.parentNode === el) {
    el.insertBefore(mark, anchorNode.nextSibling);
  } else {
    el.append(mark);
  }
}

// Annotation styling for bilingual mode. Values come from the user's style settings
// (CSS variables on <html>), falling back to a quiet margin-note look.
export const ANNOTATION_INLINE_CSS =
  "display:inline;color:inherit;font:inherit;opacity:var(--qingyi-translation-opacity, 0.86);margin-inline-start:var(--qingyi-translation-inset, 6px);";

const BLOCK_BASE =
  "display:block;color:inherit;font:inherit;text-wrap:pretty;" +
  "opacity:var(--qingyi-translation-opacity, 0.9);" +
  "border-inline-start:var(--qingyi-translation-stroke, 2px) solid color-mix(in srgb, currentColor 28%, transparent);" +
  "padding-inline-start:var(--qingyi-translation-inset, 8px);";

export const ANNOTATION_RUN_CSS =
  BLOCK_BASE + "margin-block:var(--qingyi-translation-gap, 4px);";

export const ANNOTATION_BLOCK_CSS =
  BLOCK_BASE + "margin-block-start:var(--qingyi-translation-gap, 4px);";
