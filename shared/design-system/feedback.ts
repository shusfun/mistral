import { normalizeUiLang, resolveError, type UiLang } from "./errors";

export type FeedbackTone = "success" | "info" | "neutral" | "warning" | "error";

export interface FeedbackMessage {
  id?: number | string;
  scope?: string;
  tone: FeedbackTone;
  message: string;
  detail?: string;
  field?: string;
  actionLabel?: string;
  actionHref?: string;
  onAction?: () => void;
  createdAt?: number;
  dedupeKey?: string;
  durationMs?: number;
}

export interface ToastOptions {
  durationMs?: number;
  dedupeKey?: string;
  actionLabel?: string;
  onAction?: () => void;
}

interface ToastTimerState {
  timer?: ReturnType<typeof setTimeout>;
  remainingMs: number;
  startedAt?: number;
  pausedByUser: boolean;
  pausedByOverlay: boolean;
}

const EMPTY_TOASTS: readonly FeedbackMessage[] = [];

export interface BannerObjectInput {
  tone: FeedbackTone;
  message: string;
  detail?: string;
  field?: string;
  autoHideMs?: number;
  autoDismissMs?: number;
  actionLabel?: string;
  actionHref?: string;
  onAction?: () => void;
}

export interface ConfirmRequest {
  id: number;
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  lang?: UiLang;
  resolve: (accepted: boolean) => void;
}

type Listener = () => void;

let nextMessageId = 1;
let nextConfirmId = 1;

class FeedbackStore {
  private banners = new Map<string, FeedbackMessage>();
  private bannerTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private toasts: FeedbackMessage[] = [];
  private toastTimers = new Map<number, ToastTimerState>();
  private overlayIds = new Set<string>();
  private busyObjects = new Map<string, Set<string>>();
  private confirmQueue: ConfirmRequest[] = [];
  private listeners = new Set<Listener>();

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private notify() {
    for (const listener of this.listeners) listener();
  }

  getBanner(scope: string): FeedbackMessage | undefined {
    return this.banners.get(scope);
  }

  getToasts(): readonly FeedbackMessage[] {
    return this.toasts;
  }

  getVisibleToasts(): readonly FeedbackMessage[] {
    return this.overlayIds.size > 0 ? EMPTY_TOASTS : this.toasts;
  }

  isOverlayOpen(): boolean {
    return this.overlayIds.size > 0;
  }

  setOverlayOpen(kind: "modal" | "drawer", open: boolean, id: string): void {
    const key = `${kind}:${id}`;
    const wasOpen = this.overlayIds.size > 0;
    if (open) {
      this.overlayIds.add(key);
    } else {
      this.overlayIds.delete(key);
    }
    const nowOpen = this.overlayIds.size > 0;
    if (wasOpen === nowOpen) return;

    if (nowOpen) {
      const now = Date.now();
      for (const state of this.toastTimers.values()) {
        if (!state.pausedByOverlay) {
          if (state.timer) {
            clearTimeout(state.timer);
            state.timer = undefined;
          }
          if (!state.pausedByUser && state.startedAt !== undefined) {
            const elapsed = Math.max(0, now - state.startedAt);
            state.remainingMs = Math.max(0, state.remainingMs - elapsed);
            state.startedAt = undefined;
          }
          state.pausedByOverlay = true;
        }
      }
    } else {
      const now = Date.now();
      for (const [idKey, state] of [...this.toastTimers.entries()]) {
        if (!state.pausedByOverlay) continue;
        state.pausedByOverlay = false;
        if (state.pausedByUser) continue;
        if (state.remainingMs <= 0) {
          this.dismissToast(idKey);
          continue;
        }
        state.startedAt = now;
        state.timer = setTimeout(() => {
          this.dismissToast(idKey);
        }, state.remainingMs);
      }
    }
    this.notify();
  }

  clearBanner(scope: string) {
    const timer = this.bannerTimers.get(scope);
    if (timer) {
      clearTimeout(timer);
      this.bannerTimers.delete(scope);
    }
    if (this.banners.delete(scope)) this.notify();
  }

  clearBannersExcept(keepScopes: readonly string[]) {
    let changed = false;
    for (const scope of [...this.banners.keys()]) {
      const keep = keepScopes.some(
        (prefix) =>
          scope === prefix ||
          scope.startsWith(`${prefix}-`) ||
          scope.startsWith(`${prefix}:`),
      );
      if (keep) continue;
      const timer = this.bannerTimers.get(scope);
      if (timer) {
        clearTimeout(timer);
        this.bannerTimers.delete(scope);
      }
      if (this.banners.delete(scope)) changed = true;
    }
    if (changed) this.notify();
  }

  setBanner(scope: string, input: BannerObjectInput): FeedbackMessage;
  setBanner(
    scope: string,
    tone: FeedbackTone,
    message: string,
    options?: {
      detail?: string;
      field?: string;
      autoHideMs?: number;
      autoDismissMs?: number;
      actionLabel?: string;
      actionHref?: string;
      onAction?: () => void;
    },
  ): FeedbackMessage;
  setBanner(
    scope: string,
    toneOrInput: FeedbackTone | BannerObjectInput,
    maybeMessage?: string,
    options: {
      detail?: string;
      field?: string;
      autoHideMs?: number;
      autoDismissMs?: number;
      actionLabel?: string;
      actionHref?: string;
      onAction?: () => void;
    } = {},
  ): FeedbackMessage {
    const tone: FeedbackTone =
      typeof toneOrInput === "string" ? toneOrInput : toneOrInput.tone;
    const message: string =
      typeof toneOrInput === "string"
        ? maybeMessage || ""
        : toneOrInput.message;
    const opts = typeof toneOrInput === "string" ? options : toneOrInput;
    const existingTimer = this.bannerTimers.get(scope);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.bannerTimers.delete(scope);
    }
    const item: FeedbackMessage = {
      id: nextMessageId++,
      scope,
      tone,
      message,
      detail: opts.detail,
      field: opts.field,
      actionLabel: opts.actionLabel,
      actionHref: opts.actionHref,
      onAction: opts.onAction,
      createdAt: Date.now(),
    };
    this.banners.set(scope, item);

    const autoHide =
      opts.autoHideMs ??
      opts.autoDismissMs ??
      (tone === "success" || tone === "info" ? 5000 : 0);
    if (autoHide > 0) {
      this.bannerTimers.set(
        scope,
        setTimeout(() => {
          if (this.banners.get(scope)?.id === item.id) {
            this.banners.delete(scope);
            this.bannerTimers.delete(scope);
            this.notify();
          }
        }, autoHide),
      );
    }
    this.notify();
    return item;
  }

  reportError(
    scope: string,
    err: unknown,
    langInput?: string | null,
    extra?: {
      actionLabel?: string;
      actionHref?: string;
      onAction?: () => void;
    },
  ) {
    const resolved = resolveError(err, langInput);
    if (resolved.isCancelled) {
      return this.setBanner(scope, "neutral", resolved.message, {
        autoHideMs: 5000,
      });
    }
    const detail =
      resolved.raw && resolved.raw !== resolved.message
        ? resolved.raw
        : resolved.code &&
            resolved.code !== "UNKNOWN_ERROR" &&
            !resolved.message.includes(resolved.code)
          ? resolved.code
          : undefined;
    return this.setBanner(scope, "error", resolved.message, {
      detail,
      field: resolved.field,
      ...extra,
    });
  }

  private clearToastTimer(id: number) {
    const state = this.toastTimers.get(id);
    if (state?.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    this.toastTimers.delete(id);
  }

  private scheduleToastTimer(id: number, durationMs: number) {
    this.clearToastTimer(id);
    if (durationMs <= 0) return;
    const overlayOpen = this.isOverlayOpen();
    const state: ToastTimerState = {
      remainingMs: durationMs,
      startedAt: overlayOpen ? undefined : Date.now(),
      pausedByUser: false,
      pausedByOverlay: overlayOpen,
    };
    if (!overlayOpen) {
      state.timer = setTimeout(() => {
        this.dismissToast(id);
      }, durationMs);
    }
    this.toastTimers.set(id, state);
  }

  pushToast(
    message: string,
    tone: FeedbackTone = "success",
    durationOrOptions?: number | ToastOptions,
  ): FeedbackMessage {
    const opts: ToastOptions =
      typeof durationOrOptions === "number"
        ? { durationMs: durationOrOptions }
        : durationOrOptions || {};
    const defaultDuration = tone === "error" ? 8000 : 4500;
    const durationMs =
      opts.durationMs === undefined ? defaultDuration : opts.durationMs;

    if (opts.dedupeKey) {
      const existingIdx = this.toasts.findIndex(
        (t) => t.dedupeKey === opts.dedupeKey,
      );
      if (existingIdx >= 0) {
        const existing = this.toasts[existingIdx];
        const existingId = existing.id as number;
        const updated: FeedbackMessage = {
          ...existing,
          tone,
          message,
          actionLabel: opts.actionLabel,
          onAction: opts.onAction,
          createdAt: Date.now(),
          durationMs,
        };
        const next = [...this.toasts];
        next[existingIdx] = updated;
        this.toasts = next;
        this.scheduleToastTimer(existingId, durationMs);
        this.notify();
        return updated;
      }
    }

    const item: FeedbackMessage = {
      id: nextMessageId++,
      scope: "toast",
      tone,
      message,
      actionLabel: opts.actionLabel,
      onAction: opts.onAction,
      createdAt: Date.now(),
      dedupeKey: opts.dedupeKey,
      durationMs,
    };
    const combined = [...this.toasts, item];
    if (combined.length > 4) {
      const evicted = combined.slice(0, combined.length - 4);
      for (const old of evicted) {
        if (typeof old.id === "number") this.clearToastTimer(old.id);
      }
      this.toasts = combined.slice(-4);
    } else {
      this.toasts = combined;
    }
    this.scheduleToastTimer(item.id as number, durationMs);
    this.notify();
    return item;
  }

  pauseToast(id: number) {
    const state = this.toastTimers.get(id);
    if (!state || state.pausedByUser) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    if (!state.pausedByOverlay && state.startedAt !== undefined) {
      const elapsed = Math.max(0, Date.now() - state.startedAt);
      state.remainingMs = Math.max(0, state.remainingMs - elapsed);
      state.startedAt = undefined;
    }
    state.pausedByUser = true;
  }

  resumeToast(id: number) {
    const state = this.toastTimers.get(id);
    if (!state || !state.pausedByUser) return;
    state.pausedByUser = false;
    if (state.pausedByOverlay) return;
    if (state.remainingMs <= 0) {
      this.dismissToast(id);
      return;
    }
    state.startedAt = Date.now();
    state.timer = setTimeout(() => {
      this.dismissToast(id);
    }, state.remainingMs);
  }

  dismissToast(id: number) {
    this.clearToastTimer(id);
    const before = this.toasts.length;
    this.toasts = this.toasts.filter((t) => t.id !== id);
    if (this.toasts.length !== before) this.notify();
  }

  clearToasts() {
    for (const id of [...this.toastTimers.keys()]) {
      this.clearToastTimer(id);
    }
    if (this.toasts.length) {
      this.toasts = [];
      this.notify();
    }
  }

  // --- Object-level & Action-level Busy Tracking ---
  startBusy(objectKey: string, actionKey = "default") {
    let set = this.busyObjects.get(objectKey);
    if (!set) {
      set = new Set();
      this.busyObjects.set(objectKey, set);
    }
    set.add(actionKey);
    this.notify();
  }

  endBusy(objectKey: string, actionKey = "default") {
    const set = this.busyObjects.get(objectKey);
    if (!set) return;
    set.delete(actionKey);
    if (!set.size) this.busyObjects.delete(objectKey);
    this.notify();
  }

  isBusy(objectKey: string, actionKey?: string): boolean {
    const set = this.busyObjects.get(objectKey);
    if (!set || !set.size) return false;
    return actionKey ? set.has(actionKey) : true;
  }

  async runTracked<T>(
    options: {
      objectKey: string;
      actionKey?: string;
      scope?: string;
      lang?: string | null;
      inProgressMessage?: string;
      successMessage?: string | ((result: T) => string | undefined);
      toastOnSuccess?: boolean;
    },
    fn: () => Promise<T>,
  ): Promise<T | undefined> {
    const actionKey = options.actionKey || "default";
    if (this.isBusy(options.objectKey)) return undefined;
    this.startBusy(options.objectKey, actionKey);
    if (options.scope && options.inProgressMessage) {
      this.setBanner(options.scope, "neutral", options.inProgressMessage, {
        autoHideMs: 0,
      });
    } else if (options.scope) {
      // Clear stale error before starting fresh operation
      const current = this.getBanner(options.scope);
      if (current?.tone === "error") this.clearBanner(options.scope);
    }
    try {
      const result = await fn();
      const msg =
        typeof options.successMessage === "function"
          ? options.successMessage(result)
          : options.successMessage;
      if (msg) {
        if (options.scope) {
          this.setBanner(options.scope, "success", msg);
        }
        if (options.toastOnSuccess) {
          this.pushToast(msg, "success");
        }
      }
      return result;
    } catch (err) {
      if (options.scope) {
        this.reportError(options.scope, err, options.lang);
      } else {
        const resolved = resolveError(err, options.lang);
        this.pushToast(
          resolved.message,
          resolved.isCancelled ? "neutral" : "error",
        );
      }
      return undefined;
    } finally {
      this.endBusy(options.objectKey, actionKey);
    }
  }

  // --- FIFO Confirmation Queue (never silently rejects concurrent requests) ---
  getActiveConfirm(): ConfirmRequest | undefined {
    return this.confirmQueue[0];
  }

  getConfirmQueueLength(): number {
    return this.confirmQueue.length;
  }

  enqueueConfirm(options: {
    message: string;
    title?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    danger?: boolean;
    lang?: string | null;
  }): Promise<boolean> {
    return this.enqueueConfirmRequest(options).promise;
  }

  enqueueConfirmRequest(options: {
    message: string;
    title?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    danger?: boolean;
    lang?: string | null;
  }): { id: number; promise: Promise<boolean> } {
    const id = nextConfirmId++;
    const promise = new Promise<boolean>((resolve) => {
      this.confirmQueue = [
        ...this.confirmQueue,
        {
          id,
          title: options.title,
          message: options.message,
          confirmLabel: options.confirmLabel,
          cancelLabel: options.cancelLabel,
          danger: options.danger,
          lang: normalizeUiLang(options.lang),
          resolve,
        },
      ];
      this.notify();
    });
    return { id, promise };
  }

  cancelConfirm(id: number): boolean {
    const idx = this.confirmQueue.findIndex((item) => item.id === id);
    if (idx < 0) return false;
    const [removed] = this.confirmQueue.splice(idx, 1);
    this.confirmQueue = [...this.confirmQueue];
    this.notify();
    removed.resolve(false);
    return true;
  }

  resolveActiveConfirm(accepted: boolean) {
    const active = this.confirmQueue[0];
    if (!active) return;
    this.confirmQueue = this.confirmQueue.slice(1);
    this.notify();
    active.resolve(accepted);
  }
}

export const feedbackStore = new FeedbackStore();

export interface RunTrackedOptions<T> {
  key?: string;
  objectKey?: string;
  actionKey?: string;
  scope?: string;
  lang?: string | null;
  inProgressMessage?: string;
  successMessage?: string | ((result: T) => string | undefined);
  toastOnSuccess?: boolean;
}

export function runTracked<T>(
  options: RunTrackedOptions<T>,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  return feedbackStore.runTracked(
    {
      ...options,
      objectKey: options.objectKey || options.key || "default",
    },
    fn,
  );
}

export interface ConfirmActionOptions {
  message: string;
  title?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  lang?: string | null;
}

export function confirmAction(options: ConfirmActionOptions): Promise<boolean>;
export function confirmAction(
  message: string,
  title?: string,
  confirmLabel?: string,
  options?: { cancelLabel?: string; danger?: boolean; lang?: string | null },
): Promise<boolean>;
export function confirmAction(
  messageOrOptions: string | ConfirmActionOptions,
  title?: string,
  confirmLabel?: string,
  options?: { cancelLabel?: string; danger?: boolean; lang?: string | null },
): Promise<boolean> {
  if (typeof messageOrOptions === "object") {
    return feedbackStore.enqueueConfirm({
      ...messageOrOptions,
      lang:
        messageOrOptions.lang ??
        (typeof document !== "undefined"
          ? document.documentElement.lang
          : "zh-CN"),
    });
  }
  return feedbackStore.enqueueConfirm({
    message: messageOrOptions,
    title,
    confirmLabel,
    cancelLabel: options?.cancelLabel,
    danger: options?.danger,
    lang:
      options?.lang ??
      (typeof document !== "undefined"
        ? document.documentElement.lang
        : "zh-CN"),
  });
}

export function toast(
  message: string,
  tone: FeedbackTone = "success",
  durationOrOptions?: number | ToastOptions,
) {
  return feedbackStore.pushToast(message, tone, durationOrOptions);
}

export function applyTheme(theme?: string | null) {
  if (typeof document === "undefined") return;
  if (theme === "light" || theme === "dark") {
    document.documentElement.dataset.theme = theme;
  } else {
    delete document.documentElement.dataset.theme;
  }
}

// Monotonic sequence + AbortController gate so stale async responses never overwrite newer state.
export interface RequestTicket {
  readonly seq: number;
  readonly signal: AbortSignal;
  isCurrent(): boolean;
}

export function createRequestGate() {
  let seq = 0;
  let controller: AbortController | undefined;
  return {
    next(abortPrevious = true): RequestTicket {
      if (abortPrevious) controller?.abort();
      const currentSeq = ++seq;
      const currentController = new AbortController();
      controller = currentController;
      return {
        seq: currentSeq,
        signal: currentController.signal,
        isCurrent: () =>
          currentSeq === seq && !currentController.signal.aborted,
      };
    },
    abort() {
      seq++;
      controller?.abort();
      controller = undefined;
    },
    get currentSeq() {
      return seq;
    },
  };
}

// 掩码占位符仅由圆点、中点或星号构成（长度 ≥ 3），任何情况下都禁止复制进剪贴板。
const MASK_PLACEHOLDER_RE = /^[\u2022\u25CF\u00B7*]{3,}$/;

export function isMaskedPlaceholder(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length >= 3 && MASK_PLACEHOLDER_RE.test(trimmed);
}

export function resolveCopyText({
  value,
  masked = false,
  copyValue,
}: {
  value: string;
  masked?: boolean;
  copyValue?: string;
}): string | undefined {
  if (copyValue && !isMaskedPlaceholder(copyValue)) {
    return copyValue;
  }
  if (masked) {
    return undefined;
  }
  if (value && !isMaskedPlaceholder(value)) {
    return value;
  }
  return undefined;
}

export function computeNextFocusIndex(
  currentIndex: number,
  count: number,
  shiftKey: boolean,
): number {
  if (count <= 0) return -1;
  if (shiftKey) {
    return currentIndex <= 0 || currentIndex >= count ? count - 1 : currentIndex - 1;
  }
  return currentIndex < 0 || currentIndex >= count - 1 ? 0 : currentIndex + 1;
}

export function formatStepperTitle(
  action: "decrease" | "increase",
  title: string | undefined,
  en: boolean,
): string {
  const label = title?.trim();
  if (action === "decrease") {
    return label ? (en ? `Decrease ${label}` : `减小${label}`) : en ? "Decrease" : "减小";
  }
  return label ? (en ? `Increase ${label}` : `增大${label}`) : en ? "Increase" : "增大";
}

export function hasActiveTopPopover<T>(
  openItems: readonly T[],
  staleItems: ReadonlySet<T>,
): boolean {
  for (const item of openItems) {
    if (!staleItems.has(item)) return true;
  }
  return false;
}
