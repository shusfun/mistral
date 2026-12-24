import themeTokens from "@shared/design-system/tokens.css";
import ladderTokens from "../ui/tokens-ladder.css";
import progressStyles from "../ui/progress.css";
import { decideOverlayClose } from "@shared/design-system/overlay-policy";
import {
  extractTokenSlices,
  orderedPlaceholders,
  validTranslation,
} from "../types";
import {
  DEFAULT_UI_LANG,
  normalizePageLang as normalizeUiLang,
  resolvePageError,
} from "./errors-lite";
import type { OriginText } from "./origin";

const ICON_CLOSE =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>';
const ICON_RETRY =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.6-3.7"/><path d="M13 2.8v2.7h-2.7"/></svg>';
const ICON_PEN =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.5 3.5l2 2L6 12l-2.6.6L4 10z"/></svg>';

// Pick the card palette from the page itself when the user left the theme on "system" (E-17).
function parseCssColorDark(raw: string): boolean | null {
  const s = (raw || "").trim().toLowerCase();
  if (!s || s === "transparent") return null;

  let m = s.match(/rgba?\(([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:[ ,/]+([\d.]+))?\)/);
  if (m) {
    if (m[4] !== undefined && Number(m[4]) < 0.5) return null;
    const [r, g, b] = [m[1], m[2], m[3]].map((v) => Number(v) / 255);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.45;
  }

  m = s.match(/hsla?\(([\d.]+)(?:deg|rad|turn)?[ ,]+([\d.]+)%[ ,]+([\d.]+)%(?:[ ,/]+([\d.]+))?\)/);
  if (m) {
    if (m[4] !== undefined && Number(m[4]) < 0.5) return null;
    return Number(m[3]) / 100 < 0.45;
  }

  m = s.match(/ok(?:lch|lab)\(([\d.]+)(%)?(?:[^/)]*)(?:\/\s*([\d.]+)(%)?)?\)/);
  if (m) {
    if (m[3] !== undefined) {
      const alpha = m[4] ? Number(m[3]) / 100 : Number(m[3]);
      if (alpha < 0.5) return null;
    }
    const lightness = m[2] ? Number(m[1]) / 100 : Number(m[1]);
    return lightness < 0.55;
  }

  m = s.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/);
  if (m) {
    if (m[4] !== undefined && Number(m[4]) < 0.5) return null;
    const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.45;
  }

  return null;
}

function hostPrefersDark(): boolean {
  const pickScheme = (el: Element | null) => {
    if (!el) return null;
    const cs = (getComputedStyle(el).colorScheme || "").toLowerCase();
    const tokens = cs.split(/\s+/).filter(Boolean);
    if (tokens.includes("dark") && !tokens.includes("light")) return true;
    if (tokens.includes("light") && !tokens.includes("dark")) return false;
    return null;
  };
  const pickBg = (el: Element | null) => {
    if (!el) return null;
    return parseCssColorDark(getComputedStyle(el).backgroundColor);
  };
  const fromBg = pickBg(document.body) ?? pickBg(document.documentElement);
  const fromScheme =
    pickScheme(document.body) ?? pickScheme(document.documentElement);
  if (fromBg !== null) return fromBg;
  if (fromScheme !== null) return fromScheme;
  return matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
}

// Strict host-level style isolation so page div/html rules cannot distort or hide overlay (Q-V1, Q-V2).
const HOST_ISOLATION_CSS =
  "all:initial!important;position:fixed!important;inset:0 auto auto 0!important;width:0!important;height:0!important;overflow:visible!important;z-index:2147483647!important;display:block!important;visibility:visible!important;opacity:1!important;transform:none!important;filter:none!important;contain:none!important;pointer-events:none!important;";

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
  let popoverGuard: {
    mode: "selection" | "revision" | "error";
    isDirty: () => boolean;
    showConfirm: () => void;
    confirmOpen: boolean;
  } | null = null;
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

  function renderTextWithPlaceholderChips(
    container: HTMLElement,
    text: string,
    isEn: boolean,
  ) {
    const tokenRe = /__QY(\d+)__/g;
    let cursor = 0;
    let match: RegExpExecArray | null;
    let count = 0;
    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > cursor) {
        container.append(document.createTextNode(text.slice(cursor, match.index)));
      }
      count++;
      const chip = document.createElement("span");
      chip.className = "qy-ph-chip";
      chip.setAttribute("contenteditable", "false");
      chip.textContent = isEn ? `Part ${count}` : `片段 ${count}`;
      container.append(chip);
      cursor = match.index + match[0].length;
    }
    if (cursor < text.length) {
      container.append(document.createTextNode(text.slice(cursor)));
    }
  }

  function showSelectionPopover(params: {
    rect: DOMRect;
    source: string;
    hasLineBreaks?: boolean;
    preserveLineBreaks?: boolean;
    canSaveRevision?: boolean;
    loading?: boolean;
    translation?: string;
    origin?: OriginText;
    error?: string;
    onTogglePreserveLines?: (next: boolean) => void;
    onRetranslateSource?: (editedSource: string) => void;
  }) {
    const isEn = en();
    popoverGuard = {
      mode: "selection",
      isDirty: () => false,
      showConfirm: closePopover,
      confirmOpen: false,
    };
    popoverEl.classList.remove("narrow", "qy-rev-popover");
    popoverEl.replaceChildren();

    const head = document.createElement("div");
    head.className = "popover-head";
    const titleWrap = document.createElement("div");
    titleWrap.className = "popover-title";
    const titleText = document.createElement("span");
    titleText.textContent = isEn ? "Selection" : "划词翻译";
    titleWrap.append(titleText);

    if (params.hasLineBreaks && params.onTogglePreserveLines) {
      const modeBtn = document.createElement("button");
      modeBtn.type = "button";
      modeBtn.className = "mode-toggle";
      const lineByLine = !!params.preserveLineBreaks;
      modeBtn.textContent = lineByLine
        ? isEn
          ? "Line-by-line"
          : "按原换行"
        : isEn
          ? "Smart merge"
          : "合并段落";
      modeBtn.title = lineByLine
        ? isEn
          ? "Click to reconstruct paragraphs"
          : "点击切换为智能合并段落"
        : isEn
          ? "Click to translate line-by-line"
          : "点击切换为按原换行逐行翻译";
      modeBtn.onclick = () => params.onTogglePreserveLines!(!lineByLine);
      titleWrap.append(modeBtn);
    }

    head.append(titleWrap, closeButton(isEn));
    popoverEl.append(head);

    const body = document.createElement("div");
    body.className = params.error ? "popover-body error" : "popover-body";
    if (params.loading) {
      body.className = "popover-body loading";
      body.setAttribute(
        "aria-label",
        isEn ? "Translating…" : "正在翻译选中内容…",
      );
      for (const w of [92, 78, 54]) {
        const line = document.createElement("span");
        line.className = "skeleton-line";
        line.style.width = `${w}%`;
        body.append(line);
      }
    } else if (params.error) {
      body.setAttribute("role", "alert");
      body.textContent = params.error;
    } else {
      body.textContent = params.translation || "";
    }
    popoverEl.append(body);

    if (params.origin && !params.loading && !params.error) {
      popoverEl.append(originLine(params.origin));
    }

    if (!params.loading) {
      const actions = document.createElement("div");
      actions.className = "popover-actions";
      const statusMsg = document.createElement("div");
      statusMsg.className = "popover-status";
      statusMsg.hidden = true;

      if (params.translation && !params.error) {
        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "btn primary";
        copyBtn.textContent = isEn ? "Copy" : "复制译文";
        copyBtn.onclick = async () => {
          try {
            await navigator.clipboard.writeText(params.translation!);
            statusMsg.textContent = isEn ? "Copied." : "已复制译文。";
            statusMsg.hidden = false;
          } catch {
            statusMsg.textContent = isEn ? "Copy failed." : "复制失败。";
            statusMsg.hidden = false;
          }
        };
        actions.append(copyBtn);
      }

      let editorWrap: HTMLDivElement | null = null;
      if (params.onRetranslateSource) {
        const editSrcBtn = document.createElement("button");
        editSrcBtn.type = "button";
        editSrcBtn.className = "btn";
        editSrcBtn.textContent = isEn ? "Source" : "原文";
        editorWrap = document.createElement("div");
        editorWrap.className = "popover-editor-wrap";
        editorWrap.hidden = true;

        const srcArea = document.createElement("textarea");
        srcArea.rows = 3;
        srcArea.value = params.source;

        const reBtn = document.createElement("button");
        reBtn.type = "button";
        reBtn.className = "btn primary";
        reBtn.textContent = isEn ? "Re-translate" : "重新翻译";
        reBtn.onclick = () => {
          const val = srcArea.value.trim();
          if (val) params.onRetranslateSource!(val);
        };
        editorWrap.append(srcArea, reBtn);

        editSrcBtn.onclick = () => {
          editorWrap!.hidden = !editorWrap!.hidden;
          positionPopoverNear(params.rect);
          if (!editorWrap!.hidden) srcArea.focus();
        };
        actions.append(editSrcBtn);
      }

      if (
        params.translation &&
        !params.error &&
        params.canSaveRevision !== false
      ) {
        const reviseBtn = document.createElement("button");
        reviseBtn.type = "button";
        reviseBtn.className = "btn";
        reviseBtn.textContent = isEn ? "Save revision" : "存为修订";
        reviseBtn.onclick = () => {
          showRevisionEditor({
            rect: params.rect,
            source: params.source,
            initialTranslation: params.translation!,
          });
        };
        actions.append(reviseBtn);
      }

      if (actions.childElementCount > 0) {
        popoverEl.append(actions, statusMsg);
      }
      if (editorWrap) {
        popoverEl.append(editorWrap);
      }
    }

    positionPopoverNear(params.rect);
  }

  function autoGrowTextarea(area: HTMLTextAreaElement) {
    area.style.height = "auto";
    const h = Math.max(34, Math.min(180, area.scrollHeight || 34));
    area.style.height = `${h}px`;
    area.style.overflowY = (area.scrollHeight || 0) > 180 ? "auto" : "hidden";
  }

  function showRevisionEditor(params: {
    rect: DOMRect;
    source: string;
    initialTranslation: string;
    onSaved?: (newTranslation: string) => void;
  }) {
    const isEn = en();
    popoverEl.classList.remove("narrow");
    popoverEl.classList.add("qy-rev-popover");
    popoverEl.replaceChildren();

    const head = document.createElement("div");
    head.className = "popover-head qy-rev-head";
    const title = document.createElement("div");
    title.className = "popover-title strong";
    title.textContent = isEn
      ? "Edit & Save Revision"
      : "修正译文并存为用户修订";
    head.append(title, closeButton(isEn));

    const revBody = document.createElement("div");
    revBody.className = "qy-rev-body";

    const srcBox = document.createElement("div");
    srcBox.className = "popover-source";
    renderTextWithPlaceholderChips(srcBox, params.source, isEn);

    // Protect internal __QY0__ placeholders with non-editable chips and per-segment inputs (E-02).
    const tokens = orderedPlaceholders(params.source).filter((t) =>
      /^__QY\d+__$/.test(t),
    );
    let readCurrentValue: () => string;
    let focusFirst: () => void;
    let editorNode: HTMLElement;
    const growAreas: HTMLTextAreaElement[] = [];

    if (tokens.length === 0) {
      const editor = document.createElement("textarea");
      editor.value = params.initialTranslation;
      readCurrentValue = () => editor.value.trim();
      focusFirst = () => editor.focus();
      editorNode = editor;
    } else {
      const segWrap = document.createElement("div");
      segWrap.className = "qy-rev-segments";
      const parsed = extractTokenSlices(tokens, params.initialTranslation);
      const initialEntries =
        parsed ??
        tokens.map((token, i) => ({
          token,
          text:
            i === 0
              ? params.initialTranslation.replace(/__QY\d+__/g, "")
              : "",
        }));
      const slots: { token: string; area: HTMLTextAreaElement }[] = [];

      initialEntries.forEach((entry, i) => {
        const tokMatch = /^__QY(\d+)__$/.exec(entry.token);
        const displayIdx = tokMatch ? Number(tokMatch[1]) + 1 : i + 1;

        const sep = document.createElement("div");
        sep.className = "qy-rev-sep";
        const chip = document.createElement("span");
        chip.className = "qy-ph-chip";
        chip.setAttribute("contenteditable", "false");
        chip.textContent = isEn ? `Part ${displayIdx}` : `片段 ${displayIdx}`;
        sep.append(chip);
        segWrap.append(sep);

        const area = document.createElement("textarea");
        area.rows = 1;
        area.value = entry.text;
        area.addEventListener("input", () => autoGrowTextarea(area));
        growAreas.push(area);
        slots.push({ token: entry.token, area });
        segWrap.append(area);
      });

      readCurrentValue = () =>
        slots
          .map(({ token, area }) => `${token}${area.value}`)
          .join("")
          .trim();
      focusFirst = () => slots[0]?.area.focus();
      editorNode = segWrap;
    }

    revBody.append(srcBox, editorNode);

    const initialTrimmed = params.initialTranslation.trim();
    const confirmBar = document.createElement("div");
    confirmBar.className = "qy-rev-confirm";
    confirmBar.hidden = true;
    const confirmText = document.createElement("span");
    confirmText.textContent = isEn
      ? "Discard unsaved revision?"
      : "放弃未保存的修订？";
    const confirmActions = document.createElement("div");
    confirmActions.className = "qy-rev-confirm-actions";
    const keepEditingBtn = document.createElement("button");
    keepEditingBtn.type = "button";
    keepEditingBtn.className = "btn";
    keepEditingBtn.textContent = isEn ? "Keep editing" : "继续编辑";
    keepEditingBtn.onclick = () => {
      confirmBar.hidden = true;
      if (popoverGuard) popoverGuard.confirmOpen = false;
      positionPopoverNear(lastPopoverRect || params.rect);
      focusFirst();
    };
    const discardBtn = document.createElement("button");
    discardBtn.type = "button";
    discardBtn.className = "btn";
    discardBtn.textContent = isEn ? "Discard" : "放弃并关闭";
    discardBtn.onclick = closePopover;
    confirmActions.append(keepEditingBtn, discardBtn);
    confirmBar.append(confirmText, confirmActions);

    popoverGuard = {
      mode: "revision",
      isDirty: () => readCurrentValue() !== initialTrimmed,
      confirmOpen: false,
      showConfirm: () => {
        if (popoverGuard) popoverGuard.confirmOpen = true;
        confirmBar.hidden = false;
        positionPopoverNear(lastPopoverRect || params.rect);
        keepEditingBtn.focus();
      },
    };

    const statusMsg = document.createElement("div");
    statusMsg.className = "popover-status";
    statusMsg.hidden = true;

    const actions = document.createElement("div");
    actions.className = "popover-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn";
    cancelBtn.textContent = isEn ? "Cancel" : "取消";
    cancelBtn.onclick = () => requestClosePopover("cancel");

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "btn primary";
    saveBtn.textContent = isEn ? "Save revision" : "保存修订";
    saveBtn.onclick = async () => {
      const nextVal = readCurrentValue();
      if (!validTranslation(params.source, nextVal)) {
        statusMsg.hidden = false;
        statusMsg.setAttribute("role", "alert");
        statusMsg.textContent = resolvePageError(
          "invalid_translation",
          lang,
        ).message;
        positionPopoverNear(lastPopoverRect || params.rect);
        return;
      }
      saveBtn.disabled = true;
      try {
        await callbacks.onSaveRevision({
          source: params.source,
          translation: nextVal,
        });
        params.onSaved?.(nextVal);
        closePopover();
      } catch (err) {
        saveBtn.disabled = false;
        statusMsg.hidden = false;
        statusMsg.setAttribute("role", "alert");
        statusMsg.textContent = resolvePageError(err, lang).message;
        positionPopoverNear(lastPopoverRect || params.rect);
      }
    };

    const revFoot = document.createElement("div");
    revFoot.className = "qy-rev-foot";
    actions.append(cancelBtn, saveBtn);
    revFoot.append(confirmBar, statusMsg, actions);
    popoverEl.append(head, revBody, revFoot);
    positionPopoverNear(params.rect);
    if (growAreas.length > 0) {
      growAreas.forEach(autoGrowTextarea);
      positionPopoverNear(params.rect);
    }
    focusFirst();
  }

  function closeButton(isEn: boolean) {
    const close = document.createElement("button");
    close.type = "button";
    close.className = "close icon-btn";
    close.innerHTML = ICON_CLOSE;
    close.setAttribute("aria-label", isEn ? "Close" : "关闭");
    close.title = isEn ? "Close" : "关闭";
    close.onclick = () => requestClosePopover("close-button");
    return close;
  }

  function originLine(origin: OriginText) {
    const line = document.createElement("div");
    line.className = "origin";
    line.dataset.tone = origin.tone;
    const dot = document.createElement("span");
    dot.className = "origin-dot";
    const title = document.createElement("span");
    title.className = "origin-title";
    title.textContent = origin.title;
    line.append(dot, title);
    if (origin.detail) {
      const detail = document.createElement("span");
      detail.className = "origin-detail";
      detail.textContent = origin.detail;
      detail.title = origin.detail;
      line.append(detail);
    }
    return line;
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
    if (!popoverEl.hidden || areaModeActive) return;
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
    if (params.origin) foot.append(originLine(params.origin));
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
  function showErrorDetails(params: {
    rect: DOMRect;
    message: string;
    code: string;
    actionLabel?: string;
    onAction?: () => void;
    onRetry: () => void;
  }) {
    const isEn = en();
    hideHoverCard(true);
    popoverGuard = {
      mode: "error",
      isDirty: () => false,
      showConfirm: closePopover,
      confirmOpen: false,
    };
    popoverEl.classList.remove("qy-rev-popover");
    popoverEl.replaceChildren();
    popoverEl.classList.add("narrow");
    const head = document.createElement("div");
    head.className = "popover-head";
    const title = document.createElement("div");
    title.className = "popover-title strong";
    title.textContent = isEn
      ? "This paragraph wasn't translated"
      : "这段没有译出来";
    head.append(title, closeButton(isEn));
    const body = document.createElement("p");
    body.className = "popover-reason";
    body.textContent = params.message;
    const diag = document.createElement("details");
    diag.className = "popover-diag";
    const diagSummary = document.createElement("summary");
    diagSummary.textContent = isEn ? "Diagnostic details" : "诊断信息";
    const diagBody = document.createElement("div");
    diagBody.className = "popover-diag-row";
    const code = document.createElement("code");
    code.className = "popover-code";
    code.textContent = params.code;
    const copyDiag = document.createElement("button");
    copyDiag.type = "button";
    copyDiag.className = "btn popover-diag-copy";
    copyDiag.textContent = isEn ? "Copy" : "复制";
    copyDiag.onclick = async () => {
      const payload = `${params.code}\n${params.message}`;
      try {
        await navigator.clipboard.writeText(payload);
        copyDiag.textContent = isEn ? "Copied" : "已复制";
      } catch {
        copyDiag.textContent = isEn ? "Copy failed" : "复制失败";
      }
      window.setTimeout(() => {
        copyDiag.textContent = isEn ? "Copy" : "复制";
      }, 1600);
    };
    diagBody.append(code, copyDiag);
    diag.append(diagSummary, diagBody);
    const actions = document.createElement("div");
    actions.className = "popover-actions";
    const isReloaded = params.code === "EXTENSION_RELOADED";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "btn primary";
    if (isReloaded) {
      retry.textContent =
        params.actionLabel || (isEn ? "Refresh page" : "刷新页面");
      retry.onclick = () => {
        closePopover();
        if (params.onAction) params.onAction();
        else window.location.reload();
      };
      actions.append(retry);
    } else {
      retry.innerHTML = `${ICON_RETRY}<span>${isEn ? "Try again" : "重试这段"}</span>`;
      retry.onclick = () => {
        closePopover();
        params.onRetry();
      };
      actions.append(retry);
      if (params.actionLabel && params.onAction) {
        const fixBtn = document.createElement("button");
        fixBtn.type = "button";
        fixBtn.className = "btn";
        fixBtn.textContent = params.actionLabel;
        fixBtn.onclick = () => {
          closePopover();
          params.onAction!();
        };
        actions.append(fixBtn);
      }
    }
    popoverEl.append(head, body, diag, actions);
    positionPopoverNear(params.rect);
    retry.focus();
  }

  // --- Area Selection Mode ("框选区域翻译") ---
  let areaModeActive = false;
  let areaStart: { x: number; y: number } | null = null;

  function swallowClickOnce(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function onAreaCancel() {
    stopAreaSelection();
  }

  function stopAreaSelection() {
    if (!areaModeActive) return;
    areaModeActive = false;
    areaStart = null;
    areaBannerEl.hidden = true;
    areaRectEl.hidden = true;
    document.documentElement.style.cursor = "";
    window.removeEventListener("pointerdown", onAreaDown, true);
    window.removeEventListener("pointermove", onAreaMove, true);
    window.removeEventListener("pointerup", onAreaUp, true);
    window.removeEventListener("pointercancel", onAreaCancel, true);
    window.removeEventListener("blur", onAreaCancel, true);
    maybeUnmountIfIdle();
  }

  function onAreaDown(e: PointerEvent) {
    if (!areaModeActive || e.button !== 0) return;
    if ((e.target as Element)?.closest?.("qingyi-overlay")) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    areaStart = { x: e.clientX, y: e.clientY };
    areaRectEl.style.left = `${e.clientX}px`;
    areaRectEl.style.top = `${e.clientY}px`;
    areaRectEl.style.width = "0px";
    areaRectEl.style.height = "0px";
    areaRectEl.hidden = false;
  }

  function onAreaMove(e: PointerEvent) {
    if (!areaModeActive || !areaStart) return;
    const left = Math.min(areaStart.x, e.clientX);
    const top = Math.min(areaStart.y, e.clientY);
    const width = Math.abs(e.clientX - areaStart.x);
    const height = Math.abs(e.clientY - areaStart.y);
    areaRectEl.style.left = `${left}px`;
    areaRectEl.style.top = `${top}px`;
    areaRectEl.style.width = `${width}px`;
    areaRectEl.style.height = `${height}px`;
  }

  function onAreaUp(e: PointerEvent) {
    if (!areaModeActive || !areaStart) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    // Swallow the trailing click emitted by pointerup so host links/buttons never fire (E-13).
    window.addEventListener("click", swallowClickOnce, {
      capture: true,
      once: true,
    });
    setTimeout(() => {
      window.removeEventListener("click", swallowClickOnce, true);
    }, 100);
    const left = Math.min(areaStart.x, e.clientX);
    const top = Math.min(areaStart.y, e.clientY);
    const right = Math.max(areaStart.x, e.clientX);
    const bottom = Math.max(areaStart.y, e.clientY);
    stopAreaSelection();

    if (right - left < 8 && bottom - top < 8) {
      const hit = document.elementFromPoint(e.clientX, e.clientY);
      if (hit && hit !== document.body && hit !== document.documentElement) {
        callbacks.onAreaSelected([hit]);
      }
      return;
    }

    const picked: Element[] = [];
    const candidates = document.body.querySelectorAll(
      "p,li,h1,h2,h3,h4,h5,h6,td,th,blockquote,dt,dd,figcaption,div,section,article",
    );
    for (const el of Array.from(candidates)) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const intersects =
        r.right >= left &&
        r.left <= right &&
        r.bottom >= top &&
        r.top <= bottom;
      if (intersects) picked.push(el);
    }
    if (picked.length) callbacks.onAreaSelected(picked);
  }

  function startAreaSelection() {
    if (!initial.isTopFrame) return;
    ensureMounted();
    areaModeActive = true;
    areaBannerEl.textContent = en()
      ? "Drag a rectangle (or click a block) to translate only that area · Press Esc to cancel"
      : "拖动框选要翻译的区域（或直接点击段落块）· 按 Esc 取消";
    areaBannerEl.hidden = false;
    document.documentElement.style.cursor = "crosshair";
    window.addEventListener("pointerdown", onAreaDown, true);
    window.addEventListener("pointermove", onAreaMove, true);
    window.addEventListener("pointerup", onAreaUp, true);
    window.addEventListener("pointercancel", onAreaCancel, true);
    window.addEventListener("blur", onAreaCancel, true);
  }

  // Global Esc & outside-click dismissal for popover / area mode, and always-in-viewport resize clamp (Q-46).
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (areaModeActive) {
        e.preventDefault();
        stopAreaSelection();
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
    startAreaSelection,
    getLang: () => lang,
  };
}
