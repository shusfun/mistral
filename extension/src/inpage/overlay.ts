import themeTokens from "@shared/design-system/tokens.css";
import ladderTokens from "../ui/tokens-ladder.css";
import progressStyles from "../ui/progress.css";
import { decideOverlayClose } from "@shared/design-system/overlay-policy";
import {
  DEFAULT_UI_LANG,
  normalizePageLang as normalizeUiLang,
} from "./errors-lite";
import type { OriginText } from "./origin";
import {
  HOST_ISOLATION_CSS,
  hostPrefersDark,
  ICON_CLOSE,
  ICON_PEN,
} from "./overlay-theme";
import {
  createCloseButton,
  createOriginLine,
  renderErrorDetailsPopover,
  renderSelectionPopover,
  type ErrorDetailsParams,
  type PopoverGuard,
  type SelectionPopoverParams,
} from "./overlay-selection";
import {
  renderRevisionEditorPopover,
  type RevisionEditorParams,
} from "./overlay-revision";
import { createAreaSelector } from "./overlay-area";

export interface OverlayCallbacks {
  onOpenSettings: () => void;
  onSavePosition: (pos: { x: number; y: number }) => void;
  onSaveRevision: (payload: {
    source: string;
    translation: string;
  }) => Promise<void>;
  onAreaSelected: (elements: Element[]) => void;
}

export interface ProgressSnapshot {
  statusText: string;
  hintText?: string;
  actionLabel?: string;
  onAction?: () => void;
  tone?: "neutral" | "warning" | "error";
  rendered: number;
  discovered: number;
  hits: number;
  queued: number;
  requests: number;
  failed: number;
  capped?: boolean;
  forceShow?: boolean;
}

export function createInPageOverlay(
  initial: {
    theme: string;
    locale?: string;
    progressVisible: boolean;
    position?: { x: number; y: number };
    isTopFrame: boolean;
  },
  callbacks: OverlayCallbacks,
) {
  let lang = normalizeUiLang(
    initial.locale ||
      (typeof navigator !== "undefined" ? navigator.language : DEFAULT_UI_LANG),
  );
  let progressVisible = initial.progressVisible;
  let position = initial.position;
  let closedForSession = false;
  let forceVisible = false;
  let progressActivated = false;
  let boxWidth = 301;
  let boxHeight = 85;
  let rafId = 0;
  let fallbackTimerId: ReturnType<typeof setTimeout> | undefined;
  let pendingSnapshot: ProgressSnapshot | undefined;

  const host = document.createElement("qingyi-overlay");
  host.dataset.qingyi = "ui";
  host.style.cssText = HOST_ISOLATION_CSS;
  let themePreference = initial.theme || "system";
  const resolveTheme = () =>
    themePreference === "light" || themePreference === "dark"
      ? themePreference
      : hostPrefersDark()
        ? "dark"
        : "light";
  host.dataset.theme = resolveTheme();

  // Promote host to browser top layer where supported so modal <dialog> cannot cover it (Q-V2).
  try {
    if ("popover" in host) {
      (host as any).popover = "manual";
    }
  } catch {
    // fallback to z-index: 2147483647
  }

  const shadow = host.attachShadow({ mode: "closed" });
  const en = () => lang === "en";

  shadow.innerHTML = `
    <style>${themeTokens}${ladderTokens}${progressStyles}</style>
    <section class="box" hidden aria-label="轻译统计" data-tone="running">
      <div class="top">
        <button type="button" class="settings"><span class="brand-mark" aria-hidden="true"></span><span class="brand-label">轻译</span></button>
        <span class="state-dot" aria-hidden="true"></span>
        <span class="state" role="status"></span>
        <button type="button" class="close icon-btn" aria-label="关闭本页进度条">${ICON_CLOSE}</button>
      </div>
      <span class="hint-line" hidden></span>
      <div class="meter">
        <div class="track" role="progressbar" aria-label="翻译进度" aria-valuemin="0" aria-valuemax="100">
          <div class="fill"></div>
        </div>
        <span class="pct"></span>
      </div>
      <div class="counts"></div>
      <button type="button" class="state-action btn" hidden></button>
    </section>
    <section class="popover" hidden role="dialog"></section>
    <section class="hovercard" hidden role="region" aria-label="译文详情"></section>
    <div class="area-banner" hidden></div>
    <div class="area-rect" hidden></div>
  `;

  const box = shadow.querySelector(".box") as HTMLElement;
  const settingsBtn = shadow.querySelector(".settings") as HTMLButtonElement;
  const stateEl = shadow.querySelector(".state") as HTMLElement;
  const hintEl = shadow.querySelector(".hint-line") as HTMLElement;
  const actionBtn = shadow.querySelector(".state-action") as HTMLButtonElement;
  const closeBtn = shadow.querySelector(".close") as HTMLButtonElement;
  const countsEl = shadow.querySelector(".counts") as HTMLElement;
  const trackEl = shadow.querySelector(".track") as HTMLElement;
  const fillEl = shadow.querySelector(".fill") as HTMLElement;
  const pctEl = shadow.querySelector(".pct") as HTMLElement;
  const brandLabel = shadow.querySelector(".brand-label") as HTMLElement;
  const hoverEl = shadow.querySelector(".hovercard") as HTMLElement;
  const popoverEl = shadow.querySelector(".popover") as HTMLElement;
  const areaBannerEl = shadow.querySelector(".area-banner") as HTMLElement;
  const areaRectEl = shadow.querySelector(".area-rect") as HTMLElement;

  function syncLabels() {
    const isEn = en();
    brandLabel.textContent = isEn ? "Qingyi" : "轻译";
    settingsBtn.title = isEn
      ? "Click to open Settings; drag to reposition"
      : "点击打开设置；拖动记住位置";
    settingsBtn.setAttribute(
      "aria-label",
      isEn ? "Qingyi Settings, drag to reposition" : "轻译设置，拖动可调整位置",
    );
    closeBtn.setAttribute(
      "aria-label",
      isEn ? "Hide progress bar on this page" : "关闭本页进度条",
    );
    box.setAttribute("aria-label", isEn ? "Qingyi progress" : "轻译统计");
    trackEl.setAttribute(
      "aria-label",
      isEn ? "Translation progress" : "翻译进度",
    );
    hoverEl.setAttribute(
      "aria-label",
      isEn ? "Translation details" : "译文详情",
    );
  }
  syncLabels();

  function ensureMounted() {
    const parentTarget =
      (document.fullscreenElement as HTMLElement | null) ||
      document.documentElement;
    if (!parentTarget) return;
    if (host.parentElement !== parentTarget) {
      parentTarget.append(host);
      try {
        if (typeof (host as any).showPopover === "function") {
          (host as any).showPopover();
        }
      } catch {
        // ignore if already open or unsupported
      }
    }
  }

  function getHostOffset(): { left: number; top: number } {
    const docRect = document.documentElement?.getBoundingClientRect?.();
    let isPopoverOpen = false;
    try {
      isPopoverOpen = host.matches(":popover-open");
    } catch {
      isPopoverOpen = false;
    }
    if (docRect && !isPopoverOpen) {
      const cs = getComputedStyle(document.documentElement);
      if (
        cs.transform !== "none" ||
        cs.filter !== "none" ||
        cs.perspective !== "none" ||
        cs.contain.includes("paint")
      ) {
        return { left: docRect.left, top: docRect.top };
      }
    }
    return { left: 0, top: 0 };
  }

  function clampPositionToViewport() {
    if (!position || drag) return;
    // Compensate if <html> has transform/filter creating a shifted containing block (Q-V2).
    const offset = getHostOffset();
    const maxLeft = Math.max(7, innerWidth - boxWidth - 7);
    const maxTop = Math.max(7, innerHeight - boxHeight - 7);
    const left = Math.max(7, Math.min(maxLeft, position.x * innerWidth));
    const top = Math.max(7, Math.min(maxTop, position.y * innerHeight));
    box.style.right = "auto";
    box.style.bottom = "auto";
    box.style.left = `${left - offset.left}px`;
    box.style.top = `${top - offset.top}px`;
  }

  function maybeUnmountIfIdle() {
    if (
      box.hidden &&
      popoverEl.hidden &&
      hoverEl.hidden &&
      areaBannerEl.hidden &&
      host.isConnected
    ) {
      host.remove();
    }
  }

  function updateVisibility() {
    if (!initial.isTopFrame) {
      box.hidden = true;
      return;
    }
    const shouldHide =
      !progressActivated ||
      (!forceVisible && (closedForSession || progressVisible === false));
    box.hidden = shouldHide;
    if (!shouldHide) {
      ensureMounted();
      const rect = box.getBoundingClientRect();
      if (rect.width > 0) boxWidth = rect.width;
      if (rect.height > 0) boxHeight = rect.height;
      clampPositionToViewport();
    } else {
      maybeUnmountIfIdle();
    }
  }

  closeBtn.addEventListener("click", () => {
    closedForSession = true;
    forceVisible = false;
    box.hidden = true;
    maybeUnmountIfIdle();
  });

  let suppressClick = false;
  settingsBtn.addEventListener("click", (e) => {
    if (suppressClick) {
      suppressClick = false;
      e.preventDefault();
      return;
    }
    callbacks.onOpenSettings();
  });
  settingsBtn.addEventListener("keydown", () => {
    suppressClick = false;
  });

  let drag:
    | {
        x: number;
        y: number;
        left: number;
        top: number;
        moved: boolean;
        pointer: number;
      }
    | undefined;

  settingsBtn.addEventListener("pointerdown", (e) => {
    const p = e as PointerEvent;
    if (!p.isPrimary || p.button !== 0) return;
    const r = box.getBoundingClientRect();
    boxWidth = r.width || boxWidth;
    boxHeight = r.height || boxHeight;
    suppressClick = false;
    drag = {
      x: p.clientX,
      y: p.clientY,
      left: r.left,
      top: r.top,
      moved: false,
      pointer: p.pointerId,
    };
    (e.target as Element).setPointerCapture(p.pointerId);
  });

  shadow.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const p = e as PointerEvent;
    if (p.pointerId !== drag.pointer) return;
    if (Math.hypot(p.clientX - drag.x, p.clientY - drag.y) < 6 && !drag.moved)
      return;
    drag.moved = true;
    suppressClick = true;
    box.style.right = "auto";
    box.style.bottom = "auto";
    box.style.left =
      Math.max(
        7,
        Math.min(innerWidth - boxWidth - 7, drag.left + p.clientX - drag.x),
      ) + "px";
    box.style.top =
      Math.max(
        7,
        Math.min(innerHeight - boxHeight - 7, drag.top + p.clientY - drag.y),
      ) + "px";
  });

  shadow.addEventListener("pointerup", (e) => {
    if (!drag || (e as PointerEvent).pointerId !== drag.pointer) return;
    const moved = drag.moved;
    drag = undefined;
    if (!moved) {
      suppressClick = false;
      return;
    }
    // Reset suppressClick shortly after pointerup so a drag without a subsequent click never eats the next click (E-19).
    setTimeout(() => {
      suppressClick = false;
    }, 0);
    const r = box.getBoundingClientRect();
    position = {
      x: Math.max(0, Math.min(1, r.left / Math.max(1, innerWidth))),
      y: Math.max(0, Math.min(1, r.top / Math.max(1, innerHeight))),
    };
    callbacks.onSavePosition(position);
  });

  shadow.addEventListener("pointercancel", () => {
    drag = undefined;
    suppressClick = false;
    clampPositionToViewport();
  });

  function flushProgressRender() {
    rafId = 0;
    if (fallbackTimerId !== undefined) {
      clearTimeout(fallbackTimerId);
      fallbackTimerId = undefined;
    }
    const snap = pendingSnapshot;
    if (!snap || !initial.isTopFrame) return;
    if (snap.forceShow || snap.tone === "error") {
      forceVisible = true;
    }
    const isLongErrorTitle =
      snap.tone === "error" && !snap.hintText && snap.statusText.length > 14;
    const displayStatus = isLongErrorTitle
      ? en()
        ? "Translation error"
        : "翻译出错"
      : snap.statusText;
    const displayHint = isLongErrorTitle ? snap.statusText : snap.hintText;
    stateEl.textContent = displayStatus;
    stateEl.setAttribute("role", snap.tone === "error" ? "alert" : "status");
    if (displayHint) {
      hintEl.textContent = displayHint;
      hintEl.hidden = false;
    } else {
      hintEl.textContent = "";
      hintEl.hidden = true;
    }
    if (snap.actionLabel && snap.onAction) {
      actionBtn.textContent = snap.actionLabel;
      actionBtn.onclick = snap.onAction;
      actionBtn.hidden = false;
    } else {
      actionBtn.textContent = "";
      actionBtn.onclick = null;
      actionBtn.hidden = true;
    }
    const settled =
      snap.discovered > 0 &&
      snap.queued === 0 &&
      snap.rendered + snap.failed >= snap.discovered;
    box.dataset.tone =
      snap.tone === "error"
        ? "error"
        : snap.tone === "warning"
          ? "warning"
          : settled
            ? "done"
            : "running";

    const isEn = en();
    const parts = [
      isEn
        ? `${snap.rendered} / ${snap.discovered} segments`
        : `已译 ${snap.rendered} / ${snap.discovered} 段`,
    ];
    if (snap.hits)
      parts.push(isEn ? `cache ${snap.hits}` : `缓存 ${snap.hits}`);
    if (snap.queued)
      parts.push(isEn ? `queued ${snap.queued}` : `排队 ${snap.queued}`);
    if (snap.failed)
      parts.push(isEn ? `failed ${snap.failed}` : `未译出 ${snap.failed}`);
    if (snap.capped) parts.push(isEn ? "10k cap" : "已达万段上限");
    countsEl.textContent = parts.join(" · ");
    countsEl.title = isEn
      ? `Requests sent to mistral: ${snap.requests}`
      : `发往 mistral 的段落：${snap.requests}`;

    const doneCount = snap.rendered + snap.failed;
    const pct = snap.discovered
      ? Math.min(100, Math.round((doneCount / snap.discovered) * 100))
      : 0;
    fillEl.style.transform = `scaleX(${pct / 100})`;
    pctEl.textContent = snap.discovered ? `${pct}%` : "";
    trackEl.setAttribute("aria-valuenow", String(pct));
    updateVisibility();
  }

  function scheduleProgress(snapshot: ProgressSnapshot) {
    progressActivated = true;
    pendingSnapshot = snapshot;
    if (!initial.isTopFrame) return;
    if (!rafId) {
      rafId = requestAnimationFrame(flushProgressRender);
    }
    // Background tabs throttle rAF heavily; keep a lightweight timer fallback so status/errors still flush.
    if (
      typeof document !== "undefined" &&
      document.hidden &&
      fallbackTimerId === undefined
    ) {
      fallbackTimerId = setTimeout(() => {
        fallbackTimerId = undefined;
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        flushProgressRender();
      }, 120);
    }
  }

  function hideProgress() {
    progressActivated = false;
    forceVisible = false;
    box.hidden = true;
    maybeUnmountIfIdle();
  }

  // --- Selection Translation & Inline Revision Popover ---
  let popoverGuard: PopoverGuard | null = null;
  let lastPopoverRect: DOMRect | null = null;

  function positionPopoverNear(rect: DOMRect) {
    lastPopoverRect = rect;
    ensureMounted();
    popoverEl.hidden = false;
    const offset = getHostOffset();
    const popRect = popoverEl.getBoundingClientRect();
    const w = popRect.width || 340;
    const h = popRect.height || 180;
    const left = Math.max(11, Math.min(innerWidth - w - 11, rect.left));
    const spaceBelow = innerHeight - rect.bottom;
    const top =
      spaceBelow >= h + 15 || rect.top < h + 15
        ? Math.min(innerHeight - h - 11, rect.bottom + 7)
        : Math.max(11, rect.top - h - 7);
    popoverEl.style.left = `${left - offset.left}px`;
    popoverEl.style.top = `${top - offset.top}px`;
  }

  function closePopover() {
    popoverGuard = null;
    lastPopoverRect = null;
    popoverEl.classList.remove("narrow", "qy-rev-popover");
    popoverEl.hidden = true;
    popoverEl.replaceChildren();
    maybeUnmountIfIdle();
  }

  function requestClosePopover(
    source: "backdrop" | "close-button" | "cancel" | "escape",
  ) {
    if (!popoverGuard || popoverGuard.mode !== "revision") {
      closePopover();
      return;
    }
    const decision = decideOverlayClose(source, {
      dirty: popoverGuard.isDirty(),
      closable: true,
      isTop: true,
      popoverOpen: false,
    });
    if (decision === "ignore") return;
    if (decision === "confirm") {
      popoverGuard.showConfirm();
      return;
    }
    closePopover();
  }

  function closeButton(isEn: boolean) {
    return createCloseButton(isEn, () => requestClosePopover("close-button"));
  }

  function showSelectionPopover(params: SelectionPopoverParams) {
    const isEn = en();
    renderSelectionPopover(
      {
        popoverEl,
        isEn,
        closeButton: () => closeButton(isEn),
        closePopover,
        setPopoverGuard: (g) => {
          popoverGuard = g;
        },
        positionPopoverNear,
        showRevisionEditor,
      },
      params,
    );
  }

  function showRevisionEditor(params: RevisionEditorParams) {
    const isEn = en();
    renderRevisionEditorPopover(
      {
        popoverEl,
        lang,
        isEn,
        getLastPopoverRect: () => lastPopoverRect,
        getPopoverGuard: () => popoverGuard,
        setPopoverGuard: (g) => {
          popoverGuard = g;
        },
        closeButton: () => closeButton(isEn),
        closePopover,
        requestClosePopover,
        positionPopoverNear,
        onSaveRevision: callbacks.onSaveRevision,
      },
      params,
    );
  }

  function placeFloating(
    el: HTMLElement,
    rect: DOMRect,
    pointerY?: number,
    preferSide = false,
  ) {
    ensureMounted();
    el.hidden = false;
    const offset = getHostOffset();
    const r = el.getBoundingClientRect();
    const w = r.width || 320;
    const h = r.height || 120;
    const gap = 8;
    // Small chips sit in the margin beside the line so neither text is covered.
    if (preferSide && rect.right + gap + w <= innerWidth - gap) {
      el.style.left = `${rect.right + gap - offset.left}px`;
      el.style.top = `${Math.max(gap, Math.min(innerHeight - h - gap, rect.top)) - offset.top}px`;
      return;
    }
    if (preferSide) {
      el.style.left = `${Math.max(gap, Math.min(innerWidth - w - gap, rect.left)) - offset.left}px`;
      el.style.top = `${Math.min(innerHeight - h - gap, rect.bottom + gap) - offset.top}px`;
      return;
    }
    // Tall paragraphs: anchor to the line under the pointer instead of the whole block.
    const top0 =
      pointerY !== undefined && rect.height > 160 ? pointerY - 12 : rect.top;
    const bottom0 =
      pointerY !== undefined && rect.height > 160 ? pointerY + 12 : rect.bottom;
    const left = Math.max(gap, Math.min(innerWidth - w - gap, rect.left));
    const top =
      top0 >= h + gap * 2
        ? top0 - h - gap
        : Math.min(innerHeight - h - gap, bottom0 + gap);
    el.style.left = `${left - offset.left}px`;
    el.style.top = `${Math.max(gap, top) - offset.top}px`;
  }

  // --- Hover details: source text and where the translation came from ---
  let hoverPinned = false;
  hoverEl.addEventListener("pointerenter", () => {
    hoverPinned = true;
  });
  hoverEl.addEventListener("pointerleave", () => {
    hoverPinned = false;
    hideHoverCard();
  });
  hoverEl.addEventListener("focusin", () => {
    hoverPinned = true;
  });
  hoverEl.addEventListener("focusout", (e) => {
    const next = (e as FocusEvent).relatedTarget as Node | null;
    if (!next || !hoverEl.contains(next)) {
      hoverPinned = false;
      hideHoverCard();
    }
  });

  function showHoverCard(params: {
    rect: DOMRect;
    pointerY?: number;
    source?: string;
    origin?: OriginText;
    onRevise?: () => void;
  }) {
    if (!initial.isTopFrame && !params.source) return;
    if (!popoverEl.hidden || areaSelector.isActive()) return;
    const isEn = en();
    hoverEl.replaceChildren();
    hoverEl.classList.toggle("compact", !params.source);
    if (params.source) {
      const label = document.createElement("div");
      label.className = "hover-label";
      label.textContent = isEn ? "Original" : "原文";
      const src = document.createElement("div");
      src.className = "hover-source";
      src.textContent = params.source;
      src.setAttribute("lang", document.documentElement.lang || "");
      hoverEl.append(label, src);
    }
    const foot = document.createElement("div");
    foot.className = "hover-foot";
    if (params.origin) foot.append(createOriginLine(params.origin));
    if (params.onRevise) {
      const revise = document.createElement("button");
      revise.type = "button";
      revise.className = "icon-btn ghost";
      revise.innerHTML = ICON_PEN;
      const tip = isEn ? "Fix this translation" : "修正这段译文";
      revise.title = tip;
      revise.setAttribute("aria-label", tip);
      revise.onclick = () => {
        hideHoverCard(true);
        params.onRevise!();
      };
      foot.append(revise);
    }
    if (foot.childElementCount) hoverEl.append(foot);
    placeFloating(hoverEl, params.rect, params.pointerY, !params.source);
  }

  function hideHoverCard(force = false) {
    if (hoverEl.hidden || (hoverPinned && !force)) return;
    hoverPinned = false;
    hoverEl.hidden = true;
    hoverEl.replaceChildren();
    maybeUnmountIfIdle();
  }

  // --- Error details for a segment that did not come back ---
  function showErrorDetails(params: ErrorDetailsParams) {
    const isEn = en();
    renderErrorDetailsPopover(
      {
        popoverEl,
        isEn,
        hideHoverCard,
        closeButton: () => closeButton(isEn),
        closePopover,
        setPopoverGuard: (g) => {
          popoverGuard = g;
        },
        positionPopoverNear,
      },
      params,
    );
  }

  // --- Area Selection Mode ("框选区域翻译") ---
  const areaSelector = createAreaSelector({
    isTopFrame: initial.isTopFrame,
    isEn: en,
    areaBannerEl,
    areaRectEl,
    ensureMounted,
    maybeUnmountIfIdle,
    onAreaSelected: callbacks.onAreaSelected,
  });

  // Global Esc & outside-click dismissal for popover / area mode, and always-in-viewport resize clamp (Q-46).
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (areaSelector.isActive()) {
        e.preventDefault();
        areaSelector.stop();
      } else if (!popoverEl.hidden) {
        e.preventDefault();
        requestClosePopover("escape");
      }
    }
  });

  document.addEventListener(
    "pointerdown",
    (e) => {
      if (popoverEl.hidden) return;
      const path = e.composedPath();
      if (!path.includes(popoverEl)) {
        requestClosePopover("backdrop");
      }
    },
    true,
  );

  window.addEventListener("resize", () => {
    if (!box.hidden) clampPositionToViewport();
  });

  document.addEventListener("fullscreenchange", () => {
    if (!box.hidden || !popoverEl.hidden) ensureMounted();
  });

  return {
    host,
    setTheme(theme: string) {
      themePreference = theme || "system";
      host.dataset.theme = resolveTheme();
    },
    setLocale(nextLocale?: string) {
      lang = normalizeUiLang(nextLocale || navigator.language);
      syncLabels();
      if (pendingSnapshot) scheduleProgress(pendingSnapshot);
    },
    setProgressPreference(visible: boolean) {
      progressVisible = visible;
      updateVisibility();
    },
    resetSessionClose(userInitiated: boolean) {
      if (userInitiated) {
        closedForSession = false;
        forceVisible = false;
      }
      updateVisibility();
    },
    showProgressExplicitly() {
      progressActivated = true;
      closedForSession = false;
      forceVisible = true;
      updateVisibility();
      if (pendingSnapshot) flushProgressRender();
    },
    hideProgress,
    scheduleProgress,
    showSelectionPopover,
    showRevisionEditor,
    closePopover,
    showHoverCard,
    hideHoverCard,
    showErrorDetails,
    startAreaSelection: areaSelector.start,
    getLang: () => lang,
  };
}
