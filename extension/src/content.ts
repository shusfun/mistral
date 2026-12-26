import { newTrace, childTrace, validTrace } from "./trace";
import {
  MiB,
  normalizeLang,
  normalizeSource,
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
  createErrorMark,
  createPendingMark,
  placeMark,
} from "./inpage/marks";
import {
  originFromLookupSource,
  type TranslationOrigin,
} from "./inpage/origin";
import {
  applyTranslationStyleVars,
  getShadowRootAny,
  wakingNoticeCopy,
  type Unit,
} from "./inpage/content-helpers";
import { renderUnitWithDeps } from "./inpage/render-unit";
import { showPauseErrorNotice } from "./inpage/pause-notice";
import { createSelectionTranslator } from "./inpage/selection-translate";
import { dispatchStreamUnits } from "./inpage/stream-units";
import { attachHoverController } from "./inpage/hover-controller";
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
    return renderUnitWithDeps(
      {
        getTargetLang: () => info.targetLang || "zh-CN",
        getMode: () => mode,
        memKeyFor,
        pageMemory,
        originMemory,
        clearMark,
        markUnitFailed,
        onRenderedNew: () => {
          renderedCount++;
        },
        onClearedFailed: () => {
          failedCount = Math.max(0, failedCount - 1);
        },
        emit,
      },
      unit,
      value,
      version,
      t,
      origin,
    );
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
    dispatchStreamUnits(
      {
        isTopFrame,
        getGeneration: () => generation,
        getTrace: () => trace,
        isActive: () => active,
        getRuntimeLoading: () => runtimeLoading,
        setRuntimeLoading: (v) => {
          runtimeLoading = v;
        },
        getRetryNotBefore: () => retryNotBefore,
        incRunning: () => {
          running++;
        },
        decRunning: () => {
          running = Math.max(0, running - 1);
        },
        getLang: () => overlay.getLang(),
        modelQueue,
        queuedUnits,
        pendingUnits,
        streamHandlers,
        isExpectedReload: () => expectedReload,
        memKeyFor,
        leaveManagerQueue,
        clearMark,
        markUnitFailed,
        renderUnit,
        releaseInFlight,
        fanoutInFlightSuccess,
        fanoutInFlightFailure,
        updateProgress,
        pause,
        scheduleRetryAfter,
        scheduleDispatch,
        pumpModelQueue,
        complete,
        send,
      },
      picked,
    );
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
      showPauseErrorNotice({
        errorCode,
        lang: overlay.getLang(),
        isEn,
        send,
        openManagerWithFeedback,
        updateProgress,
      });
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

  const handleSelectionTranslate = createSelectionTranslator(overlay, send);
  const hoverCtrl = attachHoverController({
    overlay,
    allUnits,
    getUnitsByElement: () => unitsByElement,
    getTrace: () => trace,
    renderUnit,
    updateProgress,
  });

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
        if (hoverCtrl.hasLastContextUnit() || isTopFrame) {
          hoverCtrl.openInlineRevisionForLastTarget();
        }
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
      case "notify-waking":
        if (isTopFrame) {
          const copy = wakingNoticeCopy(overlay.getLang() === "en");
          updateProgress(copy.statusText, copy.hintText, "neutral");
        }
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
