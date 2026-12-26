import { newTrace, childTrace, validTrace } from "./trace";
import {
  extractTokenSlices,
  MiB,
  normalizeLang,
  normalizeSource,
  validTranslation,
  type Trace,
} from "./types";
import { ByteLRU } from "./memory";
import {
  resolvePageError as resolveError,
  shortErrorTitle,
} from "./inpage/errors-lite";
import {
  buildSkipSelector,
  detectMainArticleRoot,
  INLINE_INTERACTIVE_TAGS,
  inspectDomElement,
  isTextUseful,
  isVisuallyHiddenElement,
  NON_ARTICLE_CHROME_SELECTOR,
  type TextPart,
} from "./dom-collect";
import { createInPageOverlay } from "./inpage/overlay";
import {
  ANNOTATION_BLOCK_CSS,
  ANNOTATION_INLINE_CSS,
  ANNOTATION_RUN_CSS,
  createErrorMark,
  createPendingMark,
  placeMark,
} from "./inpage/marks";
import {
  describeOrigin,
  displaySource,
  originFromLookupSource,
  originFromSegment,
  type TranslationOrigin,
} from "./inpage/origin";
import {
  addBoundedDirtyRoot,
  buildPageMemoryKey,
  classifyRuntimeContextError,
  dedupeAncestorRoots,
  DIRTY_DISPATCH_DEBOUNCE_MS,
  disconnectBackoffMs,
  isFatalPageError,
  MAX_DIRTY_ROOTS,
  MAX_LOOKUP_TRANSIENT_RETRIES,
  MODEL_REFILL,
  MODEL_WINDOW,
  pickModelWindow,
  remainingRetryDelayMs,
  shouldRetryDisconnect,
} from "./inpage/stream-policy";
import { rebuildParagraphs } from "@shared/paragraph-rebuild";
import type { StreamEvent } from "./manager-client";

declare global {
  interface Window {
    __qingyi3?: { runtime: typeof chrome.runtime };
  }
}

let expectedReload = false;

if (window.__qingyi3?.runtime.id !== chrome.runtime.id) {
  window.__qingyi3 = { runtime: chrome.runtime };
  const app = launch();
  chrome.runtime.onMessage.addListener((m, s, respond) => {
    if (
      s.id !== chrome.runtime.id ||
      !["CONTROL", "STREAM_EVENT"].includes(m?.type)
    ) {
      return;
    }
    void app
      .then((a) =>
        m.type === "STREAM_EVENT" ? a.onStreamEvent(m) : a.control(m),
      )
      .then(
        () => respond({ ok: true }),
        (e) => respond({ ok: false, error: e.message }),
      );
    return true;
  });
}

async function send(
  type: string,
  payload: Record<string, unknown> = {},
): Promise<any> {
  if (!chrome.runtime?.id || expectedReload) {
    throw new Error("EXTENSION_RELOADED");
  }
  let r: any;
  try {
    r = await chrome.runtime.sendMessage({ type, ...payload });
  } catch (err) {
    const mapped = classifyRuntimeContextError(
      err,
      Boolean(chrome.runtime?.id),
      expectedReload,
    );
    if (mapped) {
      throw new Error(mapped);
    }
    throw err;
  }
  if (!r?.ok) {
    const mapped = classifyRuntimeContextError(
      r?.error,
      Boolean(chrome.runtime?.id),
      expectedReload,
    );
    throw new Error(r?.error || mapped || "EXTENSION_DISCONNECTED");
  }
  return r.data;
}

function getShadowRootAny(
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

async function launch() {
  const isTopFrame = window === window.top;
  let info = await send("PUBLIC");
  let active = false;
  let mode: "chinese" | "bilingual" =
    info.mode === "bilingual" ? "bilingual" : "chinese";
  let trace: Trace | undefined;
  let session = "";
  let running = 0;
  let requests = 0;
  let hits = 0;
  let scanning = 0;
  let generation = 0;
  let discoveredCount = 0;
  let renderedCount = 0;
  let failedCount = 0;
  let unitLimitReached = false;
  let pageForeground =
    typeof document !== "undefined" ? !document.hidden : true;
  let startQueue = Promise.resolve();

  // In-memory translation reuse on current page for instant mode toggling & re-translate (ADR 0006).
  const pageMemory = new ByteLRU<string>(4 * MiB);
  // Where each remembered translation came from, so mode toggles keep the hover details.
  const originMemory = new ByteLRU<TranslationOrigin>(256 * 1024);
  let lastRouteKey = "";

  function currentRouteKey(): string {
    const routing = info.siteRule?.routing || info.routing || "";
    const model = info.siteRule?.model || info.model || "";
    const fp = info.routeFingerprint || "";
    return `${routing}|${model}|${fp}`;
  }

  function syncRouteMemory() {
    const next = currentRouteKey();
    if (lastRouteKey && next !== lastRouteKey) {
      pageMemory.clear();
      originMemory.clear();
    }
    lastRouteKey = next;
  }
  syncRouteMemory();

  function memKeyFor(source: string): string {
    return buildPageMemoryKey({
      sourceLang: document.documentElement.lang || "auto",
      targetLang: info.targetLang || "zh-CN",
      routeKey: currentRouteKey(),
      source,
    });
  }

  type Unit = {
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

  let unitsByElement = new WeakMap<Element, Unit[]>();
  let textPartsByNode = new WeakMap<Text, TextPart>();
  const allUnits = new Set<Unit>();
  const pendingUnits = new Set<Unit>();
  const queuedUnits = new Set<Unit>();
  const modelQueue = new Map<Unit, number>();
  // In-flight singleflight map keyed by memKey so identical sources are never requested concurrently.
  const inFlightBySource = new Map<
    string,
    {
      primary: Unit;
      waiters: { unit: Unit; version: number; trace: Trace }[];
    }
  >();
  let runtimeLoading = false;
  const dirtyRoots = new Set<Node>();
  const observedRoots = new Set<Node>();
  const streamHandlers = new Map<string, (ev: StreamEvent) => void>();

  let retryNotBefore = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const visibleElements = new WeakSet<Element>();
  let viewportObserver: IntersectionObserver | undefined;
  if (typeof IntersectionObserver !== "undefined") {
    viewportObserver = new IntersectionObserver(
      (entries) => {
        let sawNewlyVisible = false;
        for (const entry of entries) {
          if (entry.isIntersecting) {
            visibleElements.add(entry.target);
            sawNewlyVisible = true;
          } else {
            visibleElements.delete(entry.target);
          }
        }
        if (sawNewlyVisible && active) {
          scheduleQueuedPriorityRefresh();
          if (pendingUnits.size > 0) scheduleDispatch(DIRTY_DISPATCH_DEBOUNCE_MS);
        }
      },
      { rootMargin: "0px" },
    );
  }

  function observeUnitVisibility(el: Element) {
    try {
      viewportObserver?.observe(el);
    } catch {
      // ignore detached or non-observable elements
    }
  }

  function releaseInFlight(memKey: string) {
    inFlightBySource.delete(memKey);
  }

  function fanoutInFlightSuccess(
    memKey: string,
    value: string,
    origin?: TranslationOrigin,
  ) {
    const entry = inFlightBySource.get(memKey);
    if (!entry) return;
    inFlightBySource.delete(memKey);
    for (const w of entry.waiters) {
      if (w.unit.translation !== undefined || !w.unit.isConnected()) continue;
      if (renderUnit(w.unit, value, w.version, w.trace, origin)) {
        hits++;
      }
    }
  }

  function fanoutInFlightFailure(memKey: string, code: string) {
    const entry = inFlightBySource.get(memKey);
    if (!entry) return;
    inFlightBySource.delete(memKey);
    for (const w of entry.waiters) {
      if (w.unit.translation !== undefined || !w.unit.isConnected()) continue;
      w.unit.dispatched = false;
      clearMark(w.unit);
      if (code === "RETRY_WAIT") {
        pendingUnits.add(w.unit);
      } else {
        markUnitFailed(w.unit, code);
      }
    }
  }

  const traceQueue: {
    trace: Trace;
    event: string;
    fields?: Record<string, unknown>;
  }[] = [];
  let traceTimer: ReturnType<typeof setTimeout> | undefined;
  let dispatchTimer: ReturnType<typeof setTimeout> | undefined;

  function flushTraces() {
    clearTimeout(traceTimer);
    traceTimer = undefined;
    if (!traceQueue.length) return;
    const chunk = traceQueue.splice(0, 128);
    void send("TRACE_BATCH", { events: chunk }).catch(() => {});
    if (traceQueue.length) {
      traceTimer = setTimeout(flushTraces, 250);
    }
  }

  function emit(
    t: Trace | undefined,
    event: string,
    fields: Record<string, unknown> = {},
    immediate = false,
  ) {
    if (!t) return;
    traceQueue.push({
      trace: t,
      event,
      fields: { time: Date.now(), ...fields },
    });
    if (immediate || traceQueue.length >= 64) {
      flushTraces();
    } else if (!traceTimer) {
      traceTimer = setTimeout(flushTraces, 400);
    }
  }

  function applyTranslationStyleVars(styleCfg: any) {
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
  applyTranslationStyleVars(info.translationStyle);

  const overlay = createInPageOverlay(
    {
      theme: info.theme || "system",
      locale: info.locale,
      progressVisible: info.progressVisible !== false,
      position: info.position,
      isTopFrame,
    },
    {
      onOpenSettings: () => {
        const t = newTrace(session || undefined);
        void send("OPEN_SETTINGS", { trace: t }).catch(() => {});
      },
      onSavePosition: (pos) => {
        info.position = pos;
        void send("POSITION", pos).catch(() => {});
      },
      onSaveRevision: async ({ source, translation }) => {
        const t = newTrace(session || undefined);
        const targetLang = normalizeLang(info.targetLang || "zh-CN");
        await send("SAVE_REVISION", {
          source,
          translation,
          sourceLang: document.documentElement.lang || "auto",
          targetLang,
          trace: t,
        });
        const memKey = memKeyFor(source);
        pageMemory.set(
          memKey,
          translation,
          source.length + translation.length + 64,
        );
      },
      onAreaSelected: (elements) => {
        void translateSelectedArea(elements);
      },
    },
  );

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes["ui.theme"]) {
      info.theme = changes["ui.theme"].newValue || "system";
      overlay.setTheme(info.theme);
    }
    if (changes["ui.locale"]) {
      info.locale = changes["ui.locale"].newValue || "";
      overlay.setLocale(info.locale);
    }
    if (changes["ui.progressVisible"]) {
      info.progressVisible = changes["ui.progressVisible"].newValue !== false;
      overlay.setProgressPreference(info.progressVisible);
    }
    if (changes["ui.translationStyle"]) {
      info.translationStyle = changes["ui.translationStyle"].newValue || null;
      applyTranslationStyleVars(info.translationStyle);
    }
  });

  let currentStatusText = overlay.getLang() === "en" ? "Ready" : "等待开始";
  let currentHintText = "";
  let currentTone: "neutral" | "warning" | "error" = "neutral";
  let currentActionLabel: string | undefined;
  let currentAction: (() => void) | undefined;

  function updateProgress(
    statusText = currentStatusText,
    hintText = currentHintText,
    tone: "neutral" | "warning" | "error" = currentTone,
    forceShow = false,
    actionLabel?: string,
    onAction?: () => void,
  ) {
    currentStatusText = statusText;
    currentHintText = hintText;
    currentTone = tone;
    currentActionLabel = actionLabel;
    currentAction = onAction;
    overlay.scheduleProgress({
      statusText,
      hintText: hintText || undefined,
      actionLabel,
      onAction,
      tone,
      rendered: renderedCount,
      discovered: discoveredCount,
      hits,
      queued: pendingUnits.size + modelQueue.size,
      requests,
      failed: failedCount,
      capped: unitLimitReached,
      forceShow,
    });
  }

  function computeViewportPriority(el: Element): 0 | 1 | 2 {
    if (visibleElements.has(el)) return 0;
    let r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0 && el.getClientRects().length === 0) {
      // display: contents elements have no box of their own; measure what they render.
      const range = document.createRange();
      range.selectNodeContents(el);
      r = range.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return 2;
    }
    if (r.bottom >= 0 && r.top <= innerHeight) return 0;
    if (r.bottom >= -600 && r.top <= innerHeight + 600) return 1;
    return 2;
  }

  function getSkipSelector(): string {
    const extra = info.siteRule?.skipSelector || "";
    const chromeSkip = info.siteRule?.articleOnly
      ? NON_ARTICLE_CHROME_SELECTOR
      : "";
    return buildSkipSelector([extra, chromeSkip].filter(Boolean).join(","));
  }

  function registerUnitOnElement(el: Element, unit: Unit) {
    let arr = unitsByElement.get(el);
    if (!arr) {
      arr = [];
      unitsByElement.set(el, arr);
    }
    arr.push(unit);
  }

  function removeUnitAccounting(unit: Unit) {
    clearMark(unit);
    if (!allUnits.has(unit)) return;
    allUnits.delete(unit);
    pendingUnits.delete(unit);
    discoveredCount = Math.max(0, discoveredCount - 1);
    if (unit.translation !== undefined) {
      renderedCount = Math.max(0, renderedCount - 1);
    }
    if (unit.failed) {
      failedCount = Math.max(0, failedCount - 1);
    }
  }

  function restoreUnit(unit: Unit) {
    clearMark(unit);
    unit.annotation?.remove();
    unit.annotation = undefined;
    if (
      unit.kind === "attribute" &&
      unit.attrName &&
      unit.originalAttr !== undefined
    ) {
      if (unit.el.isConnected) {
        unit.el.setAttribute(unit.attrName, unit.originalAttr);
      }
    } else {
      for (const p of unit.parts) {
        if (p.node.data === p.current) {
          p.node.data = p.original;
        }
        p.current = p.original;
      }
    }
    unit.showingOriginal = false;
  }

  function enqueueUnit(unit: Unit, forceViewport = false) {
    if (unit.translation !== undefined || unit.dispatched || unit.failed)
      return;
    unit.priority = forceViewport ? 0 : computeViewportPriority(unit.el);
    pendingUnits.add(unit);
  }

  function scheduleRetryAfter(delayMs: number, token: number) {
    const safeDelay = Math.max(0, delayMs);
    retryNotBefore = Math.max(retryNotBefore, Date.now() + safeDelay);
    clearTimeout(retryTimer);
    const wait = remainingRetryDelayMs(Date.now(), retryNotBefore);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (token === generation && active && pendingUnits.size > 0) {
        kick();
      }
    }, wait);
  }

  function scheduleDispatch(delayMs = DIRTY_DISPATCH_DEBOUNCE_MS) {
    if (!active || pendingUnits.size === 0) return;
    const retryWait = remainingRetryDelayMs(Date.now(), retryNotBefore);
    if (retryWait > 0) {
      scheduleRetryAfter(retryWait, generation);
      return;
    }
    if (dispatchTimer) return;
    dispatchTimer = setTimeout(() => {
      dispatchTimer = undefined;
      kick();
    }, delayMs);
  }

  function collectAttributesOnElement(
    el: Element,
    skipSelector: string,
    targetLang: string,
    forceViewport = false,
  ) {
    if (info.translateAttributes === false) return;
    if (el.closest(skipSelector) || isVisuallyHiddenElement(el)) return;
    const existingList = unitsByElement.get(el) || [];

    for (const attrName of ["placeholder", "title"]) {
      const val = el.getAttribute(attrName);
      if (!val || !isTextUseful(val, targetLang)) continue;
      if (discoveredCount >= 10000) {
        unitLimitReached = true;
        return;
      }
      const key = `attr:${attrName}`;
      const existing = existingList.find((u) => u.key === key);
      if (existing) {
        if (existing.translation && val === existing.translation) continue;
        if (val === existing.originalAttr) {
          enqueueUnit(existing, forceViewport);
          continue;
        }
        restoreUnit(existing);
        removeUnitAccounting(existing);
      }
      const priority = forceViewport ? 0 : computeViewportPriority(el);
      const unit: Unit = {
        kind: "attribute",
        key,
        el,
        attrName,
        originalAttr: val,
        parts: [],
        source: val.trim(),
        priority,
        dispatched: false,
        version: 0,
        isConnected: () => el.isConnected,
      };
      allUnits.add(unit);
      discoveredCount++;
      registerUnitOnElement(el, unit);
      enqueueUnit(unit, forceViewport);
    }
  }

  function collectElementTree(root: Node): Element[] {
    const skipSelector = getSkipSelector();
    const pending: Element[] =
      root instanceof Element
        ? [root]
        : Array.from(root.childNodes).filter(
            (n): n is Element => n instanceof Element,
          );
    return pending.filter(
      (el) => el !== overlay.host && !el.matches(skipSelector),
    );
  }

  function processElement(el: Element, forceViewport = false) {
    if (el === overlay.host) return;
    const skipSelector = getSkipSelector();
    if (el.matches(skipSelector)) return;

    const shadowRoot = getShadowRootAny(el, overlay.host);
    if (shadowRoot && !observedRoots.has(shadowRoot)) {
      observeRoot(shadowRoot);
      scan(shadowRoot, forceViewport);
    }

    const targetLang = info.targetLang || "zh-CN";
    collectAttributesOnElement(el, skipSelector, targetLang, forceViewport);

    if (
      el.getClientRects().length === 0 &&
      getComputedStyle(el).display !== "contents"
    ) {
      return [];
    }
    const { groups, descendInto } = inspectDomElement(
      el,
      skipSelector,
      targetLang,
    );

    const existingList = unitsByElement.get(el);
    if (groups.length > 0) {
      if (existingList) {
        const textUnits = existingList.filter((u) => u.kind !== "attribute");
        const unchanged =
          textUnits.length === groups.length &&
          textUnits.every(
            (u, idx) =>
              u.parts.length === groups[idx].parts.length &&
              u.parts.every(
                (p, pi) =>
                  p.node === groups[idx].parts[pi].node &&
                  p.node.isConnected &&
                  p.node.data === p.current,
              ),
          );
        if (unchanged) {
          for (const u of textUnits) enqueueUnit(u, forceViewport);
          return descendInto;
        }
        for (const oldUnit of textUnits) {
          restoreUnit(oldUnit);
          removeUnitAccounting(oldUnit);
          oldUnit.version++;
        }
        unitsByElement.set(
          el,
          existingList.filter((u) => u.kind === "attribute"),
        );
        const rechecked = inspectDomElement(el, skipSelector, targetLang);
        groups.splice(0, groups.length, ...rechecked.groups);
      }

      for (let gi = 0; gi < groups.length; gi++) {
        if (discoveredCount >= 10000) {
          unitLimitReached = true;
          break;
        }
        const g = groups[gi];
        const priority = forceViewport ? 0 : computeViewportPriority(el);
        const unit: Unit = {
          kind: g.kind,
          key: `${g.kind}:${gi}`,
          el: g.el,
          anchorNode: g.anchorNode,
          parts: g.parts,
          source: g.source,
          priority,
          dispatched: false,
          version: 0,
          isConnected: () =>
            g.el.isConnected && g.parts.every((p) => p.node.isConnected),
        };
        allUnits.add(unit);
        discoveredCount++;
        registerUnitOnElement(el, unit);
        for (const p of g.parts) {
          textPartsByNode.set(p.node, p);
        }
        observeUnitVisibility(el);
        enqueueUnit(unit, forceViewport);
      }
    }

    return descendInto;
  }

  function scan(
    root: Node,
    forceViewport = false,
    deferDispatch = false,
    onDone?: () => void,
  ) {
    if (!active || !root.isConnected) {
      onDone?.();
      return;
    }
    const t = trace ? childTrace(trace) : undefined;
    const start = performance.now();
    const token = generation;
    scanning++;
    emit(t, "scan.start", { outcome: "started" });
    const pending = collectElementTree(root);

    const step = () => {
      if (!active || token !== generation) {
        scanning--;
        onDone?.();
        return;
      }
      const budget = performance.now() + 10;
      while (pending.length && performance.now() < budget) {
        const el = pending.pop()!;
        const children = processElement(el, forceViewport);
        if (children && children.length) {
          for (let i = children.length - 1; i >= 0; i--) {
            pending.push(children[i]);
          }
        }
      }
      if (pending.length) {
        if (!deferDispatch && pendingUnits.size >= 64) scheduleDispatch(16);
        setTimeout(step, 0);
      } else {
        scanning--;
        for (const unit of allUnits) {
          if (!unit.isConnected()) {
            unit.annotation?.remove();
            removeUnitAccounting(unit);
          }
        }
        emit(t, "scan.end", {
          outcome: "success",
          durationMs: performance.now() - start,
          items: discoveredCount,
        });
        if (onDone) {
          onDone();
        } else if (pendingUnits.size > 0) {
          if (deferDispatch) scheduleDispatch(DIRTY_DISPATCH_DEBOUNCE_MS);
          else kick();
        } else if (!running) {
          complete();
        }
      }
    };
    step();
  }

  function leaveManagerQueue(unit: Unit) {
    unit.queued = undefined;
    queuedUnits.delete(unit);
  }

  let priorityTimer: ReturnType<typeof setTimeout> | undefined;

  // Segments already queued in the manager keep the priority they were sent with; tell it when scrolling or tab focus changes that.
  function refreshQueuedPriorities() {
    const changes = new Map<string, { index: number; priority: number }[]>();
    for (const u of queuedUnits) {
      if (!u.queued || !u.isConnected()) {
        leaveManagerQueue(u);
        continue;
      }
      const next = pageForeground ? computeViewportPriority(u.el) : 3;
      if (next === u.queued.priority) continue;
      u.queued.priority = next;
      const list = changes.get(u.queued.streamId) || [];
      list.push({ index: u.queued.index, priority: next });
      changes.set(u.queued.streamId, list);
    }
    for (const [streamId, updates] of changes) {
      void send("REPRIORITIZE", {
        streamId,
        updates,
        trace: trace ? childTrace(trace) : newTrace(),
      }).catch(() => {});
    }
  }

  function scheduleQueuedPriorityRefresh() {
    if (priorityTimer || (queuedUnits.size === 0 && modelQueue.size === 0))
      return;
    priorityTimer = setTimeout(() => {
      priorityTimer = undefined;
      refreshQueuedPriorities();
      pumpModelQueue();
    }, 200);
  }

  // --- Presentation hooks: quiet inline marks (no effect on queueing or extraction) ---
  const markedUnits = new Set<Unit>();

  function wantsInlineMark(unit: Unit, minChars: number) {
    if (unit.kind === "attribute" || !(unit.el instanceof HTMLElement)) {
      return false;
    }
    const text = unit.source.replace(/__QY\d+__/g, "").trim();
    if (INLINE_INTERACTIVE_TAGS.has(unit.el.tagName) && text.length <= 42) {
      return false;
    }
    return text.length >= minChars;
  }

  function clearMark(unit: Unit) {
    if (!unit.mark) return;
    unit.mark.remove();
    unit.mark = undefined;
    markedUnits.delete(unit);
  }

  function clearAllMarks() {
    for (const u of markedUnits) {
      u.mark?.remove();
      u.mark = undefined;
    }
    markedUnits.clear();
  }

  function showPendingMark(unit: Unit) {
    if (unit.mark || !wantsInlineMark(unit, 12)) return;
    const mark = createPendingMark();
    placeMark(mark, unit.el, unit.anchorNode, unit.kind === "inline-run");
    unit.mark = mark;
    markedUnits.add(unit);
  }

  function openManagerWithFeedback(route = "") {
    void send("OPEN_MANAGER", { route })
      .then((res: any) => {
        if (res && res.ok === false) {
          const code = res.errorCode || "manager_window_unavailable";
          const resolved = resolveError(code, overlay.getLang());
          updateProgress(
            shortErrorTitle(code, overlay.getLang()),
            resolved.message,
            "error",
            true,
            resolved.action?.label,
            resolved.action
              ? () => runErrorAction(resolved.action)
              : undefined,
          );
        }
      })
      .catch((err) => {
        const resolved = resolveError(err, overlay.getLang());
        updateProgress(
          shortErrorTitle(err, overlay.getLang()),
          resolved.message,
          "error",
          true,
        );
      });
  }

  function runErrorAction(
    action: { kind: "open-settings" | "open-manager" | "reload-page"; route?: string } | undefined,
  ) {
    if (action?.kind === "reload-page") {
      window.location.reload();
      return;
    }
    if (action?.kind === "open-settings") {
      void send("OPEN_SETTINGS", {
        section: action.route || "manager",
      }).catch(() => {});
    } else {
      openManagerWithFeedback(action?.route || "");
    }
  }

  function showErrorMark(unit: Unit) {
    clearMark(unit);
    if (!unit.isConnected() || !wantsInlineMark(unit, 2)) return;
    const isEn = overlay.getLang() === "en";
    const mark = createErrorMark(
      isEn ? "Not translated — show why" : "这段未译出，点开查看原因",
      (anchor) => {
        const resolved = resolveError(
          unit.errorCode || "TRANSLATION_FAILED",
          overlay.getLang(),
        );
        overlay.showErrorDetails({
          rect: anchor.getBoundingClientRect(),
          message: resolved.message,
          code: resolved.code,
          actionLabel: resolved.action?.label,
          onAction: resolved.action
            ? () => runErrorAction(resolved.action)
            : undefined,
          onRetry: () => retryUnit(unit),
        });
      },
    );
    placeMark(mark, unit.el, unit.anchorNode, unit.kind === "inline-run");
    unit.mark = mark;
    markedUnits.add(unit);
  }

  function retryUnit(unit: Unit) {
    if (!unit.failed) return;
    clearMark(unit);
    unit.failed = false;
    unit.errorCode = undefined;
    unit.dispatched = false;
    failedCount = Math.max(0, failedCount - 1);
    if (!active) {
      void start(mode, undefined, true);
      return;
    }
    enqueueUnit(unit, true);
    updateProgress(
      overlay.getLang() === "en" ? "Retrying paragraph…" : "正在重试这段…",
      "",
      "neutral",
    );
    scheduleDispatch();
  }

  function markUnitFailed(unit: Unit, code = "TRANSLATION_FAILED") {
    unit.errorCode = code;
    if (!unit.failed) {
      unit.failed = true;
      failedCount++;
    }
    showErrorMark(unit);
  }

  function renderUnit(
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
      markUnitFailed(unit, "INVALID_TRANSLATION");
      return false;
    }

    const targetLangAttr = normalizeLang(info.targetLang || "zh-CN");
    const memKey = memKeyFor(unit.source);
    pageMemory.set(memKey, value, unit.source.length + value.length + 64);
    if (origin && origin.kind !== "memory") {
      originMemory.set(memKey, origin, 128);
    }
    unit.origin =
      origin?.kind === "memory" ? originMemory.get(memKey) || origin : origin;

    if (unit.kind === "attribute" && unit.attrName) {
      const cleanVal = value.replace(/__QY\d+__/g, "").trim();
      unit.el.setAttribute(unit.attrName, cleanVal);
      clearMark(unit);
      if (unit.translation === undefined) renderedCount++;
      unit.translation = value;
      unit.failed = false;
      return true;
    }

    const tokens = unit.parts.map((p) => p.token);
    const slices = extractTokenSlices(tokens, value);
    if (!slices) {
      markUnitFailed(unit, "INVALID_TRANSLATION");
      return false;
    }

    clearMark(unit);
    unit.errorCode = undefined;
    unit.annotation?.remove();
    unit.annotation = undefined;
    if (unit.translation === undefined) renderedCount++;
    if (unit.failed) {
      unit.failed = false;
      failedCount = Math.max(0, failedCount - 1);
    }
    unit.translation = value;
    unit.showingOriginal = false;

    if (mode === "chinese") {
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
      if (cleanText !== unit.source.replace(/__QY\d+__/g, "").trim()) {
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
          annotation.style.cssText =
            csDisplay.includes("grid")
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
    }

    emit(childTrace(t), "render.end", {
      outcome: "success",
      items: 1,
      durationMs: performance.now() - start,
    });
    return true;
  }

  function complete() {
    if (
      !active ||
      scanning ||
      running ||
      pendingUnits.size > 0 ||
      modelQueue.size > 0
    ) {
      return;
    }
    const isEn = overlay.getLang() === "en";
    if (failedCount > 0) {
      updateProgress(
        isEn
          ? `Finished · ${failedCount} segment(s) incomplete`
          : `已完成 · ${failedCount} 段未译出`,
        isEn
          ? "Click the red dot after a paragraph to see why and retry"
          : "点段落末尾的红点可查看原因并重试",
        "warning",
      );
    } else if (unitLimitReached) {
      updateProgress(
        isEn
          ? "Translated (10,000-segment cap)"
          : "已完成（已达 10,000 段上限）",
        isEn
          ? "Use selection or area translation for remaining sections"
          : "超长页面剩余内容可用划词或框选翻译",
        "neutral",
      );
    } else {
      updateProgress(
        isEn ? "Page translated" : "全页已完成",
        isEn ? "Watching for new text" : "监听页面新增内容",
        "neutral",
      );
    }
    emit(
      trace,
      "operation.end",
      {
        outcome: failedCount ? "fallback" : "success",
        items: renderedCount,
        hits,
      },
      true,
    );
  }

  function kick() {
    if (!active || !trace || pendingUnits.size === 0) return;

    const retryWait = remainingRetryDelayMs(Date.now(), retryNotBefore);
    if (retryWait > 0) {
      scheduleRetryAfter(retryWait, generation);
      return;
    }

    const readyForRpc: Unit[] = [];

    // 1. Instant in-page memory cache reuse & in-flight source singleflight deduplication
    for (const u of Array.from(pendingUnits)) {
      pendingUnits.delete(u);
      if (!u.isConnected()) {
        removeUnitAccounting(u);
        continue;
      }
      // ADR 0013: skip elements whose entire content is verbatim fenced code block(s).
      const rebuiltUnit = rebuildParagraphs(u.source);
      if (rebuiltUnit.length > 0 && rebuiltUnit.every((p) => p.verbatim)) {
        u.dispatched = true;
        continue;
      }
      u.priority = computeViewportPriority(u.el);
      const memKey = memKeyFor(u.source);
      const memHit = pageMemory.get(memKey);
      if (
        memHit &&
        renderUnit(u, memHit, u.version, trace, { kind: "memory" })
      ) {
        hits++;
        continue;
      }
      const inflight = inFlightBySource.get(memKey);
      if (inflight) {
        u.dispatched = true;
        showPendingMark(u);
        inflight.waiters.push({ unit: u, version: u.version, trace });
        if (u.priority < inflight.primary.priority) {
          inflight.primary.priority = u.priority;
        }
        continue;
      }
      u.dispatched = true;
      showPendingMark(u);
      inFlightBySource.set(memKey, { primary: u, waiters: [] });
      readyForRpc.push(u);
    }

    if (!readyForRpc.length) {
      updateProgress();
      complete();
      return;
    }

    // Sort by viewport priority (0 -> 1 -> 2) so first chunks always carry viewport content
    readyForRpc.sort((a, b) => a.priority - b.priority);

    for (let offset = 0; offset < readyForRpc.length; offset += 256) {
      const batch = readyForRpc.slice(offset, offset + 256);
      const batchMemKeys = batch.map((u) => memKeyFor(u.source));
      const versions = batch.map((u) => u.version);
      const token = generation;
      const batchTrace = childTrace(trace, { batchId: crypto.randomUUID() });
      running++;

      void (async () => {
        const isEn = overlay.getLang() === "en";
        updateProgress(isEn ? "Checking mistral cache" : "正在查询管理器缓存");

        const cached = await send("LOOKUP", {
          sources: batch.map((u) => u.source),
          sourceLang: document.documentElement.lang || "auto",
          trace: batchTrace,
        });
        if (token !== generation) return;

        const misses: { unitIdx: number }[] = [];
        batch.forEach((u, idx) => {
          const val = cached.translations?.[idx];
          const origin = originFromLookupSource(cached.sources?.[idx]);
          if (val && renderUnit(u, val, versions[idx], batchTrace, origin)) {
            hits++;
            fanoutInFlightSuccess(batchMemKeys[idx], val, origin);
          } else {
            misses.push({ unitIdx: idx });
          }
        });
        updateProgress();

        if (!misses.length) return;

        requests += misses.length;
        runtimeLoading = cached.runtime_state === "loading";
        for (const m of misses) {
          modelQueue.set(batch[m.unitIdx], versions[m.unitIdx]);
        }
        pumpModelQueue();
      })()
        .catch((err) => {
          if (token !== generation) return;
          const code =
            err instanceof Error ? err.message : "TRANSLATION_FAILED";

          if (code === "EXTENSION_RELOADED") {
            for (const mk of batchMemKeys) releaseInFlight(mk);
            for (const u of batch) {
              if (u.translation === undefined) {
                u.dispatched = false;
                clearMark(u);
              }
            }
            pause("error", "EXTENSION_RELOADED");
            return;
          }

          if (code === "EXTENSION_DISCONNECTED" && chrome.runtime?.id && !expectedReload) {
            const retryable: Unit[] = [];
            let maxAttempt = 0;
            batch.forEach((u, idx) => {
              if (u.translation !== undefined) {
                releaseInFlight(batchMemKeys[idx]);
                return;
              }
              const prev = u.disconnectRetries ?? 0;
              if (shouldRetryDisconnect(prev)) {
                u.disconnectRetries = prev + 1;
                maxAttempt = Math.max(maxAttempt, u.disconnectRetries);
                u.dispatched = false;
                pendingUnits.add(u);
                retryable.push(u);
                fanoutInFlightFailure(batchMemKeys[idx], "RETRY_WAIT");
              } else {
                markUnitFailed(u, "EXTENSION_DISCONNECTED");
                fanoutInFlightFailure(batchMemKeys[idx], "EXTENSION_DISCONNECTED");
              }
            });
            if (retryable.length > 0) {
              scheduleRetryAfter(disconnectBackoffMs(maxAttempt), token);
            } else {
              updateProgress();
            }
            return;
          }

          if (isFatalPageError(code)) {
            for (const mk of batchMemKeys) releaseInFlight(mk);
            for (const u of batch) {
              if (u.translation === undefined) {
                u.dispatched = false;
                clearMark(u);
              }
            }
            pause("error", code);
            return;
          }

          // Non-fatal per-batch LOOKUP errors (timeout, single-batch 5xx, transient stream error)
          // must NOT pause() the whole page and kill healthy sibling batches.
          let maxAttempt = 0;
          batch.forEach((u, idx) => {
            if (u.translation !== undefined) {
              releaseInFlight(batchMemKeys[idx]);
              return;
            }
            const prev = u.lookupRetries ?? 0;
            if (prev < MAX_LOOKUP_TRANSIENT_RETRIES) {
              u.lookupRetries = prev + 1;
              maxAttempt = Math.max(maxAttempt, u.lookupRetries);
              u.dispatched = false;
              pendingUnits.add(u);
              fanoutInFlightFailure(batchMemKeys[idx], "RETRY_WAIT");
            } else {
              markUnitFailed(u, code);
              fanoutInFlightFailure(batchMemKeys[idx], code);
            }
          });
          if (maxAttempt > 0) {
            scheduleRetryAfter(disconnectBackoffMs(maxAttempt), token);
          } else {
            updateProgress();
          }
        })
        .finally(() => {
          running = Math.max(0, running - 1);
          if (active && token === generation) {
            if (pendingUnits.size > 0) {
              const retryWait = remainingRetryDelayMs(Date.now(), retryNotBefore);
              if (retryWait > 0) {
                scheduleRetryAfter(retryWait, token);
              } else {
                scheduleDispatch(0);
              }
            } else {
              complete();
            }
          }
        });
    }
  }

  // Text waiting for the model is sent a window at a time, so what the reader scrolls to never sits behind the whole page.
  function pumpModelQueue() {
    if (!active || !trace || modelQueue.size === 0) return;
    const { picked, disconnected } = pickModelWindow({
      queue: modelQueue.keys(),
      queuedCount: queuedUnits.size,
      getPriority: (u) => (pageForeground ? computeViewportPriority(u.el) : 3),
      isConnected: (u) => u.isConnected(),
      windowSize: MODEL_WINDOW,
      refillAt: MODEL_REFILL,
    });
    for (const u of disconnected) {
      modelQueue.delete(u);
      removeUnitAccounting(u);
    }
    if (picked.length) streamUnits(picked);
  }

  function streamUnits(picked: { u: Unit; p: number }[]) {
    const token = generation;
    const streamId = crypto.randomUUID();
    const streamTrace = childTrace(trace!, { batchId: streamId });
    const versions = picked.map(({ u }) => modelQueue.get(u) ?? u.version);
    picked.forEach(({ u, p }, index) => {
      modelQueue.delete(u);
      u.queued = { streamId, index, priority: p };
      queuedUnits.add(u);
    });

    const isEn = overlay.getLang() === "en";
    if (runtimeLoading) {
      updateProgress(
        isEn ? "Waking local model…" : "正在唤醒本地模型…",
        isEn
          ? "Viewport segments use cloud fallback if configured"
          : "视口内段落优先返回，其余段落就绪后逐段回填",
        "neutral",
      );
    } else {
      updateProgress(isEn ? "Streaming translations…" : "正在流式回填译文…");
    }

    let fatalError: string | undefined;
    streamHandlers.set(streamId, (ev: StreamEvent) => {
      if (token !== generation) return;
      if (ev.type === "stage") {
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
        const hint = [baseHint, timingParts.join(" · ")].filter(Boolean).join(" · ");
        updateProgress(
          isEn ? "Loading local model…" : "本地模型加载权重中…",
          hint,
          "neutral",
        );
        return;
      }
      if (ev.type === "cancelled" || ev.type === "failed") {
        const code = ev.type === "failed" ? ev.error || "translation_failed" : "CANCELLED";
        for (const { u } of picked) {
          if (u.translation === undefined && !u.failed && u.isConnected()) {
            leaveManagerQueue(u);
            const mk = memKeyFor(u.source);
            if (ev.type === "failed") {
              markUnitFailed(u, code);
              fanoutInFlightFailure(mk, code);
            } else {
              releaseInFlight(mk);
              u.dispatched = false;
              clearMark(u);
            }
          }
        }
        updateProgress();
        return;
      }
      if (ev.type === "segment") {
        const u = picked[ev.index]?.u;
        if (!u) return;
        runtimeLoading = false;
        leaveManagerQueue(u);
        const mk = memKeyFor(u.source);
        if (ev.translation) {
          const origin = originFromSegment(ev);
          renderUnit(u, ev.translation, versions[ev.index], streamTrace, origin);
          fanoutInFlightSuccess(mk, ev.translation, origin);
          updateProgress(
            isEn ? "Translating…" : "正在逐段回填…",
            "",
            "neutral",
          );
        } else {
          const code = ev.error || "translation_failed";
          if (isFatalPageError(code)) {
            // Cancel stream immediately on fatal errors instead of waiting for the batch to finish (E-12).
            fatalError = code;
            for (const { u: item } of picked) {
              releaseInFlight(memKeyFor(item.source));
              if (item.translation === undefined) {
                item.dispatched = false;
                clearMark(item);
              }
            }
            pause("error", code);
            return;
          }
          markUnitFailed(u, code);
          fanoutInFlightFailure(mk, code);
          updateProgress();
        }
        if (queuedUnits.size <= MODEL_REFILL) pumpModelQueue();
      }
    });

    running++;
    void send("TRANSLATE_STREAM", {
      streamId,
      segments: picked.map(({ u, p }, index) => ({
        index,
        source: u.source,
        priority: p,
      })),
      sourceLang: document.documentElement.lang || "auto",
      trace: streamTrace,
    })
      .then(() => {
        if (token !== generation || fatalError) return;
        // Clear pending placeholders and mark any segment that never received a result as failed (E-12).
        for (const { u } of picked) {
          if (u.translation === undefined && !u.failed && u.isConnected()) {
            leaveManagerQueue(u);
            markUnitFailed(u, "STREAM_INTERRUPTED");
            fanoutInFlightFailure(memKeyFor(u.source), "STREAM_INTERRUPTED");
          } else {
            releaseInFlight(memKeyFor(u.source));
          }
        }
        updateProgress();
      })
      .catch((err) => {
        if (token !== generation || fatalError) return;
        const code = err instanceof Error ? err.message : "translation_failed";
        if (code === "EXTENSION_DISCONNECTED" && chrome.runtime?.id && !expectedReload) {
          const retryable: Unit[] = [];
          let maxAttempt = 0;
          for (const { u } of picked) {
            const mk = memKeyFor(u.source);
            if (u.translation !== undefined) {
              releaseInFlight(mk);
              continue;
            }
            const prev = u.disconnectRetries ?? 0;
            if (shouldRetryDisconnect(prev)) {
              u.disconnectRetries = prev + 1;
              maxAttempt = Math.max(maxAttempt, u.disconnectRetries);
              u.dispatched = false;
              pendingUnits.add(u);
              retryable.push(u);
              fanoutInFlightFailure(mk, "RETRY_WAIT");
            } else {
              markUnitFailed(u, "EXTENSION_DISCONNECTED");
              fanoutInFlightFailure(mk, "EXTENSION_DISCONNECTED");
            }
          }
          if (retryable.length > 0) {
            scheduleRetryAfter(disconnectBackoffMs(maxAttempt), token);
          } else {
            updateProgress();
          }
          return;
        }
        for (const { u } of picked) {
          releaseInFlight(memKeyFor(u.source));
          if (u.translation === undefined) {
            u.dispatched = false;
            clearMark(u);
          }
        }
        pause("error", code);
      })
      .finally(() => {
        streamHandlers.delete(streamId);
        for (const { u } of picked) {
          if (u.queued?.streamId === streamId) leaveManagerQueue(u);
        }
        running = Math.max(0, running - 1);
        if (active && token === generation) {
          if (pendingUnits.size > 0) {
            const retryWait = remainingRetryDelayMs(Date.now(), retryNotBefore);
            if (retryWait > 0) {
              scheduleRetryAfter(retryWait, token);
            } else {
              scheduleDispatch(0);
            }
          }
          pumpModelQueue();
          complete();
        }
      });
  }

  let observer: MutationObserver | undefined;
  let scanTimer: ReturnType<typeof setTimeout> | undefined;

  function observeRoot(root: Node) {
    if (observedRoots.has(root) || !observer) return;
    observedRoots.add(root);
    observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["hidden", "aria-hidden", "placeholder", "title"],
    });
  }

  function watchDom() {
    observer?.disconnect();
    observedRoots.clear();
    observer = new MutationObserver((mutations) => {
      if (!active) return;
      for (const m of mutations) {
        const targetEl =
          m.target instanceof Element ? m.target : m.target.parentElement;
        if (!targetEl || targetEl.closest("[data-qingyi]")) continue;

        if (m.type === "childList") {
          for (const n of Array.from(m.addedNodes)) {
            if (n.nodeType === 3 && n.textContent?.trim()) {
              addBoundedDirtyRoot(dirtyRoots, targetEl, MAX_DIRTY_ROOTS);
            } else if (n instanceof Element && !n.matches("[data-qingyi]")) {
              addBoundedDirtyRoot(dirtyRoots, n, MAX_DIRTY_ROOTS);
            }
          }
        } else if (m.type === "attributes") {
          addBoundedDirtyRoot(dirtyRoots, targetEl, MAX_DIRTY_ROOTS);
        } else if (m.type === "characterData") {
          const textNode = m.target as Text;
          const ownPart = textPartsByNode.get(textNode);
          if (ownPart && ownPart.node.data === ownPart.current) {
            continue;
          }
          addBoundedDirtyRoot(dirtyRoots, targetEl, MAX_DIRTY_ROOTS);
        }
      }
      if (dirtyRoots.size && !scanTimer) {
        scanTimer = setTimeout(drainDirtyRoots, DIRTY_DISPATCH_DEBOUNCE_MS);
      }
    });
    observeRoot(document.documentElement);
  }

  function drainDirtyRoots() {
    scanTimer = undefined;
    if (!active) {
      dirtyRoots.clear();
      return;
    }
    const deduped = dedupeAncestorRoots(dirtyRoots);
    dirtyRoots.clear();
    if (!deduped.length) return;

    const batch = deduped.slice(0, 64);
    for (let i = 64; i < deduped.length; i++) {
      addBoundedDirtyRoot(dirtyRoots, deduped[i], MAX_DIRTY_ROOTS);
    }

    let remaining = batch.length;
    const onRootDone = () => {
      remaining--;
      if (remaining > 0) return;
      if (dirtyRoots.size && !scanTimer) {
        scanTimer = setTimeout(drainDirtyRoots, 50);
      }
      if (pendingUnits.size > 0) {
        scheduleDispatch(DIRTY_DISPATCH_DEBOUNCE_MS);
      } else if (!running && !scanning) {
        complete();
      }
    };

    for (const root of batch) {
      scan(root, false, true, onRootDone);
    }
  }

  function pause(
    kind:
      | "user"
      | "restart"
      | "navigation"
      | "config-updated"
      | "original"
      | "error" = "user",
    errorCode?: string,
  ) {
    if (trace) {
      emit(
        trace,
        "operation.cancel",
        { outcome: "cancelled", reason: errorCode || kind },
        true,
      );
      void send("CANCEL", { session }).catch(() => {});
    }
    active = false;
    generation++;
    // Pending placeholders belong to this run; failed dots stay so the reason remains reachable.
    for (const u of Array.from(markedUnits)) {
      if (!u.failed) clearMark(u);
    }
    overlay.hideHoverCard(true);
    pendingUnits.clear();
    modelQueue.clear();
    queuedUnits.clear();
    inFlightBySource.clear();
    dirtyRoots.clear();
    streamHandlers.clear();
    observer?.disconnect();
    observer = undefined;
    observedRoots.clear();
    clearTimeout(scanTimer);
    scanTimer = undefined;
    clearTimeout(dispatchTimer);
    dispatchTimer = undefined;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    retryNotBefore = 0;

    if (kind === "restart" || kind === "navigation") return;

    const isEn = overlay.getLang() === "en";
    if (kind === "original") {
      overlay.hideProgress();
      return;
    }
    if (kind === "config-updated") {
      updateProgress(
        isEn ? "Settings updated" : "设置已更新",
        isEn
          ? "Right-click or press shortcut to translate again"
          : "右键翻译或按快捷键继续",
        "neutral",
      );
      return;
    }
    if (kind === "error" && errorCode) {
      if (errorCode === "MANAGER_OFFLINE") {
        updateProgress(
          isEn ? "mistral Manager Not Running" : "mistral 管理器未运行",
          isEn
            ? "Launch mistral desktop app to enable translation"
            : "请先打开桌面上的 mistral 管理器后再翻译网页",
          "warning",
          true,
          isEn ? "Open Connection Guide" : "打开连接说明",
          () => {
            void send("OPEN_SETTINGS", { section: "manager" }).catch(() => {});
          },
        );
        return;
      }
      if (errorCode === "MANAGER_UPDATING") {
        updateProgress(
          isEn ? "mistral Manager Updating" : "管理器正在更新重启",
          isEn
            ? "Wait a few seconds, then translate again"
            : "稍候数秒重启完成后再次点击翻译即可",
          "warning",
          true,
        );
        return;
      }
      if (errorCode === "MANAGER_UNPAIRED") {
        updateProgress(
          isEn ? "Manager Not Paired Yet" : "尚未与 mistral 配对",
          isEn
            ? "Pair once in Qingyi Settings and approve in mistral"
            : "首次使用需配对一次，无需复制粘贴 Token",
          "warning",
          true,
          isEn ? "Pair Now" : "立即配对",
          () => {
            void send("OPEN_SETTINGS", { section: "manager" }).catch(() => {});
          },
        );
        return;
      }
      const resolved = resolveError(errorCode, overlay.getLang());
      const action = resolved.action;
      updateProgress(
        shortErrorTitle(errorCode, overlay.getLang()),
        resolved.message,
        resolved.isCancelled ? "neutral" : "error",
        !resolved.isCancelled,
        !resolved.isCancelled
          ? action?.label || (isEn ? "Open mistral" : "打开管理器排查")
          : undefined,
        !resolved.isCancelled
          ? () => {
              if (action?.kind === "reload-page") {
                window.location.reload();
                return;
              }
              if (action?.kind === "open-settings") {
                void send("OPEN_SETTINGS", {
                  section: action.route || "manager",
                }).catch(() => {});
              } else {
                openManagerWithFeedback(action?.route || "");
              }
            }
          : undefined,
      );
      return;
    }
    updateProgress(isEn ? "Paused" : "已暂停翻译", "", "neutral");
  }

  function restoreAll() {
    clearAllMarks();
    for (const u of allUnits) {
      restoreUnit(u);
      if (
        u.el instanceof HTMLElement &&
        u.el.hasAttribute("data-qingyi-orig-lang")
      ) {
        const prevLang = u.el.getAttribute("data-qingyi-orig-lang") || "";
        u.el.removeAttribute("data-qingyi-orig-lang");
        if (prevLang) u.el.setAttribute("lang", prevLang);
        else u.el.removeAttribute("lang");
      }
    }
  }

  function start(
    nextMode: string,
    provided?: Trace,
    userInitiated = false,
    skipInitialScan = false,
  ): Promise<void> {
    startQueue = startQueue
      .catch(() => {})
      .then(async () => {
        if (active) pause("restart");
        restoreAll();
        info = await send("PUBLIC");
        syncRouteMemory();
        if (info.never && !userInitiated) return;

        overlay.setTheme(info.theme || "system");
        overlay.setLocale(info.locale);
        overlay.setProgressPreference(info.progressVisible !== false);
        applyTranslationStyleVars(info.translationStyle);
        overlay.resetSessionClose(userInitiated);

        mode = nextMode === "bilingual" ? "bilingual" : "chinese";
        generation++;
        session = crypto.randomUUID();
        trace = validTrace(provided)
          ? childTrace(provided, { sessionId: session })
          : newTrace(session);
        active = true;
        requests = 0;
        hits = 0;
        discoveredCount = 0;
        renderedCount = 0;
        failedCount = 0;
        unitLimitReached = false;
        allUnits.clear();
        pendingUnits.clear();
        unitsByElement = new WeakMap();
        textPartsByNode = new WeakMap();

        emit(trace, "operation.start", { outcome: "started" });
        if (!skipInitialScan) {
          watchDom();
          const scanRoot = info.siteRule?.articleOnly
            ? detectMainArticleRoot(document)
            : document.body;
          if (scanRoot) scan(scanRoot, false, false);
          updateProgress(
            overlay.getLang() === "en" ? "Scanning page" : "正在扫描页面",
            "",
            "neutral",
          );
        }
      });
    return startQueue;
  }

  function handleSpaRoute() {
    if (!active) return;
    const scanRoot = info.siteRule?.articleOnly
      ? detectMainArticleRoot(document)
      : document.body;
    if (scanRoot) scan(scanRoot);
  }

  async function translateSelectedArea(elements: Element[]) {
    if (!active) {
      // Skip initial full-page scan so area selection never accidentally translates the whole page (E-13).
      await start(info.mode || "bilingual", undefined, true, true);
    }
    for (const el of elements) {
      const list = unitsByElement.get(el) || [];
      for (const u of list) u.dispatched = false;
      scan(el, true);
    }
    kick();
  }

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

  async function handleSelectionTranslate() {
    const sel = window.getSelection();
    const rawText = sel?.toString().trim() || "";
    if (!rawText || !sel || sel.rangeCount === 0) return;
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    await runSelectionSession({
      rawText,
      preserveLineBreaks: false,
      rect,
    });
  }

  let lastContextUnit: Unit | undefined;
  let lastContextRect: DOMRect | undefined;

  function findTranslatedUnitAt(target: EventTarget | null): Unit | undefined {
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

  // Hover details: original text (translated-only mode) and where the translation came from.
  let hoverUnit: Unit | undefined;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;

  function originalText(unit: Unit) {
    const joined = unit.parts.map((p) => p.original).join("");
    return displaySource(joined || unit.source);
  }

  function showHoverFor(unit: Unit, pointerY: number) {
    if (!unit.translation || !unit.isConnected()) return;
    const anchor = unit.annotation || unit.el;
    overlay.showHoverCard({
      rect: anchor.getBoundingClientRect(),
      pointerY,
      source: unit.annotation ? undefined : originalText(unit),
      origin: describeOrigin(unit.origin, overlay.getLang()),
      onRevise: () =>
        overlay.showRevisionEditor({
          rect: unit.el.getBoundingClientRect(),
          source: unit.source,
          initialTranslation: unit.translation!,
          onSaved: (newVal) => {
            renderUnit(unit, newVal, unit.version, trace || newTrace(), {
              kind: "revision",
            });
          },
        }),
    });
  }

  document.addEventListener(
    "pointerover",
    (e) => {
      if (e.pointerType !== "mouse" || e.buttons !== 0 || !allUnits.size) {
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
        hoverTimer = setTimeout(() => overlay.hideHoverCard(), 220);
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
      if (!allUnits.size) return;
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
      overlay.hideHoverCard(true);
    }
  });

  addEventListener(
    "scroll",
    () => {
      clearTimeout(hoverTimer);
      hoverUnit = undefined;
      overlay.hideHoverCard(true);
    },
    { capture: true, passive: true },
  );

  function openInlineRevisionForLastTarget() {
    const unit = lastContextUnit;
    if (!unit || !unit.translation) {
      const isEn = overlay.getLang() === "en";
      updateProgress(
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
    overlay.showRevisionEditor({
      rect,
      source: unit.source,
      initialTranslation: unit.translation,
      onSaved: (newVal) => {
        renderUnit(unit, newVal, unit.version, trace || newTrace(), {
          kind: "revision",
        });
      },
    });
  }

  // Background tab continues translating at lower priority (ADR 0006 — never cancels on visibilitychange!)
  function onForegroundChanged(nowForeground: boolean) {
    pageForeground = nowForeground;
    refreshQueuedPriorities();
    pumpModelQueue();
    if (nowForeground && active && pendingUnits.size > 0) {
      kick();
    }
  }

  addEventListener("scroll", scheduleQueuedPriorityRefresh, {
    capture: true,
    passive: true,
  });
  addEventListener("resize", scheduleQueuedPriorityRefresh, { passive: true });

  document.addEventListener("visibilitychange", () => {
    onForegroundChanged(!document.hidden);
  });

  async function control(m: any) {
    switch (m.command) {
      case "translate":
        return start(m.mode || info.mode, m.trace, true);
      case "toggle-mode": {
        const next = active && mode === "chinese" ? "bilingual" : "chinese";
        return start(next, m.trace, true);
      }
      case "route":
        handleSpaRoute();
        return;
      case "original":
        pause("original");
        restoreAll();
        return;
      case "pause":
        pause("user");
        return;
      case "progress":
        overlay.showProgressExplicitly();
        updateProgress(
          currentStatusText,
          currentHintText,
          currentTone,
          true,
          currentActionLabel,
          currentAction,
        );
        return;
      case "translate-selection":
        if (
          isTopFrame ||
          (window.getSelection()?.toString().trim().length || 0) > 0
        ) {
          await handleSelectionTranslate();
        }
        return;
      case "edit-translation":
        if (lastContextUnit || isTopFrame) openInlineRevisionForLastTarget();
        return;
      case "area-select":
        overlay.startAreaSelection();
        return;
      case "tab-activated":
        onForegroundChanged(!document.hidden);
        return;
      case "tab-deactivated":
        onForegroundChanged(false);
        return;
      case "config-updated":
        if (active) {
          info = await send("PUBLIC");
          syncRouteMemory();
          pause("config-updated");
        }
        return;
      case "extension-reloading":
        expectedReload = true;
        pause("error", "EXTENSION_RELOADED");
        return;
      case "notify-error":
        if (isTopFrame && m.code) {
          pause("error", m.code);
        }
        return;
      case "notify-temp-never":
        if (isTopFrame) {
          const isEn = overlay.getLang() === "en";
          updateProgress(
            isEn ? "Temporary translation" : "本次已临时翻译",
            isEn
              ? "This site stays in your Never translate list."
              : "该站点仍保持「永不翻译」规则，下次打开不会自动翻译。",
            "warning",
            true,
          );
        }
        return;
    }
  }

  let resumeAfterPageShow = false;
  document.addEventListener("qingyi-shadow-ready", (event) => {
    if (!active || !(event.target instanceof Element)) return;
    const sr = getShadowRootAny(event.target, overlay.host);
    if (sr && !observedRoots.has(sr)) {
      observeRoot(sr);
      scan(sr);
    }
  });

  addEventListener("pagehide", () => {
    resumeAfterPageShow = active;
    flushTraces();
    pause("navigation");
  });

  addEventListener("pageshow", (e) => {
    if ((e as PageTransitionEvent).persisted) {
      overlay.resetSessionClose(false);
      if (resumeAfterPageShow) void start(mode);
    }
  });

  if (info.auto && !info.never) await start(info.mode, undefined, false);

  return {
    control,
    onStreamEvent: (m: { streamId: string; event: StreamEvent }) => {
      streamHandlers.get(m.streamId)?.(m.event);
    },
  };
}
