// 渠道编辑抽屉的模型列表拉取调度器（纯 TS，不依赖 Preact/DOM）。
// 负责防抖自动拉取、同签名在途合并、异签名中止旧请求、关闭/切类型/卸载时清理定时器。
import { createRequestGate, type RequestTicket } from "@shared/design-system/feedback";

export const DEFAULT_AUTO_FETCH_DELAY = 300;

export type TimerHandle = ReturnType<typeof setTimeout>;

export interface ModelFetchTimerAdapter {
  setTimeout: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout: (handle: TimerHandle) => void;
}

export interface AutoFetchParams {
  open: boolean;
  canFetch: boolean;
  fetching: boolean;
  sig: string;
  delayMs?: number;
}

export interface BeginFetchResult {
  ticket: RequestTicket;
  keepTested: boolean;
}

export interface ModelFetchScheduler {
  /** 清空定时器和在途请求；传入 initialSig（如打开已保存渠道）时视为当前签名已拉取过。 */
  reset(opts?: { initialSig?: string }): void;
  /** 抽屉关闭、切换类型或卸载时调用：清理定时器并中止在途请求。 */
  dispose(): void;
  /** 连接签名（地址/协议/Key）变化时调用：取消定时器、中止旧请求并清空在途/已尝试标记。 */
  onSignatureChanged(): void;
  /** 仅取消待触发的防抖定时器。 */
  cancelTimer(): void;
  /** 按防抖延迟安排自动拉取；同签名已拉取、在途或已尝试时跳过。返回是否已排期。 */
  scheduleAuto(params: AutoFetchParams, run: (sig: string) => void): boolean;
  /** 发起拉取前调用；同签名已在途时返回 null 以合并请求，异签名会自动中止旧请求。 */
  beginFetch(sig: string): BeginFetchResult | null;
  /** 记录某签名已完成拉取（失败时 updateModelsConn=false，避免自动重试死循环）。 */
  markFetched(sig: string, opts?: { updateModelsConn?: boolean }): void;
  /** 新增态测试成功后更新签名状态，并返回是否需要补拉模型列表。 */
  markTestedSuccess(sig: string, hadFetchedList: boolean): { shouldAutoFetch: boolean };
  /** 在 finally 中释放本次在途状态。 */
  finishFetch(ticket: RequestTicket): void;
  /** 当前已记录的拉取签名。 */
  getFetchedSig(): string;
  /** 当前在途请求的签名（无在途时为空字符串）。 */
  getInFlightSig(): string;
  /** 判断模型列表是否相对于当前签名已过期。 */
  isStaleList(params: {
    hasFetchedAt: boolean;
    isNew: boolean;
    hasOverrides: boolean;
    sig: string;
  }): boolean;
  /** 当前是否有待触发的防抖定时器。 */
  hasPendingTimer(): boolean;
}

const defaultTimers: ModelFetchTimerAdapter = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

export function createModelFetchScheduler(timers: ModelFetchTimerAdapter = defaultTimers): ModelFetchScheduler {
  const gate = createRequestGate();
  let fetchedSig = "";
  let modelsConnSig = "";
  let inFlightSig = "";
  let autoAttemptedSig = "";
  let autoTimer: TimerHandle | undefined;

  const cancelTimer = () => {
    if (autoTimer !== undefined) {
      timers.clearTimeout(autoTimer);
      autoTimer = undefined;
    }
  };

  const clearInFlight = () => {
    cancelTimer();
    inFlightSig = "";
    gate.abort();
  };

  return {
    reset(opts) {
      clearInFlight();
      const initialSig = opts?.initialSig ?? "";
      fetchedSig = initialSig;
      modelsConnSig = initialSig;
      autoAttemptedSig = initialSig;
    },
    dispose() {
      clearInFlight();
    },
    onSignatureChanged() {
      clearInFlight();
      autoAttemptedSig = "";
    },
    cancelTimer,
    scheduleAuto({ open, canFetch, fetching, sig, delayMs = DEFAULT_AUTO_FETCH_DELAY }, run) {
      if (
        !open ||
        !canFetch ||
        fetching ||
        fetchedSig === sig ||
        inFlightSig === sig ||
        autoAttemptedSig === sig
      ) {
        return false;
      }
      cancelTimer();
      autoTimer = timers.setTimeout(() => {
        autoTimer = undefined;
        autoAttemptedSig = sig;
        run(sig);
      }, delayMs);
      return true;
    },
    beginFetch(sig) {
      cancelTimer();
      autoAttemptedSig = sig;
      if (inFlightSig === sig) {
        return null;
      }
      inFlightSig = sig;
      const ticket = gate.next();
      return { ticket, keepTested: modelsConnSig === sig };
    },
    markFetched(sig, opts) {
      fetchedSig = sig;
      if (opts?.updateModelsConn !== false) {
        modelsConnSig = sig;
      }
    },
    markTestedSuccess(sig, hadFetchedList) {
      modelsConnSig = sig;
      if (!hadFetchedList) {
        fetchedSig = sig;
        autoAttemptedSig = sig;
        return { shouldAutoFetch: false };
      }
      return { shouldAutoFetch: fetchedSig !== sig && inFlightSig !== sig };
    },
    finishFetch(ticket) {
      if (ticket.isCurrent()) {
        inFlightSig = "";
      }
    },
    getFetchedSig: () => fetchedSig,
    getInFlightSig: () => inFlightSig,
    isStaleList({ hasFetchedAt, isNew, hasOverrides, sig }) {
      return hasFetchedAt && (isNew ? fetchedSig !== sig : hasOverrides && fetchedSig !== sig);
    },
    hasPendingTimer: () => autoTimer !== undefined,
  };
}
