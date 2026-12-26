import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_AUTO_FETCH_DELAY,
  createModelFetchScheduler,
  type ModelFetchTimerAdapter,
  type TimerHandle,
} from "../src/model-fetch-scheduler";

function createFakeTimers() {
  let nextId = 1;
  const tasks = new Map<number, { fn: () => void; at: number }>();
  let now = 0;

  const adapter: ModelFetchTimerAdapter = {
    setTimeout(fn, ms) {
      const id = nextId++;
      tasks.set(id, { fn, at: now + ms });
      return id as unknown as TimerHandle;
    },
    clearTimeout(handle) {
      tasks.delete(handle as unknown as number);
    },
  };

  return {
    adapter,
    pendingCount: () => tasks.size,
    advanceBy(ms: number) {
      now += ms;
      for (;;) {
        const due = [...tasks.entries()]
          .filter(([, task]) => task.at <= now)
          .sort((a, b) => a[1].at - b[1].at);
        if (!due.length) break;
        const [id, task] = due[0];
        tasks.delete(id);
        task.fn();
      }
    },
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("改地址后防抖未到期就手动刷新：取消定时器且只发 1 次请求", async () => {
  const timers = createFakeTimers();
  const scheduler = createModelFetchScheduler(timers.adapter);
  const requests: string[] = [];

  const runFetch = (sig: string) => {
    const start = scheduler.beginFetch(sig);
    if (!start) return;
    requests.push(sig);
    // 模拟请求仍在途，同时外部再触发 scheduleAuto（如 fetching state 尚未刷新）
    scheduler.scheduleAuto({ open: true, canFetch: true, fetching: false, sig }, runFetch);
    scheduler.markFetched(sig);
    scheduler.finishFetch(start.ticket);
  };

  const sig = "llm|auto|https://a.example.com|sk-1";
  assert.equal(scheduler.scheduleAuto({ open: true, canFetch: true, fetching: false, sig }, runFetch), true);
  assert.equal(timers.pendingCount(), 1);

  // 防抖未到期时手动刷新
  timers.advanceBy(DEFAULT_AUTO_FETCH_DELAY - 100);
  runFetch(sig);

  // 定时器到期后不应再触发第 2 次
  timers.advanceBy(DEFAULT_AUTO_FETCH_DELAY + 50);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests, [sig]);
});

test("同签名在途时再次触发（手动或自动）：合并复用，只发 1 次请求", async () => {
  const timers = createFakeTimers();
  const scheduler = createModelFetchScheduler(timers.adapter);
  const inFlight: { sig: string; done: Deferred<void>; signal: AbortSignal }[] = [];

  const runFetch = (sig: string) => {
    const start = scheduler.beginFetch(sig);
    if (!start) return;
    const done = deferred<void>();
    inFlight.push({ sig, done, signal: start.ticket.signal });
    void done.promise.then(() => {
      if (start.ticket.isCurrent()) {
        scheduler.markFetched(sig);
      }
      scheduler.finishFetch(start.ticket);
    });
  };

  const sig = "llm|auto|https://same.example.com|sk-1";
  // 模拟防抖触发后，state.fetching 尚未提交前用户又点了「刷新列表」
  runFetch(sig);
  runFetch(sig);
  const scheduledWhileInFlight = scheduler.scheduleAuto(
    { open: true, canFetch: true, fetching: false, sig },
    runFetch,
  );

  assert.equal(scheduledWhileInFlight, false);
  assert.equal(inFlight.length, 1);
  assert.equal(inFlight[0].signal.aborted, false);
  assert.equal(scheduler.getInFlightSig(), sig);

  inFlight[0].done.resolve();
  await inFlight[0].done.promise;
  await Promise.resolve();

  assert.equal(scheduler.getInFlightSig(), "");
  assert.equal(scheduler.getFetchedSig(), sig);
  // 成功后同一签名不再自动排期
  assert.equal(scheduler.scheduleAuto({ open: true, canFetch: true, fetching: false, sig }, runFetch), false);
});

test("在途时签名改变：旧请求被中止，新请求发 1 次，且旧完成不覆盖新状态", async () => {
  const timers = createFakeTimers();
  const scheduler = createModelFetchScheduler(timers.adapter);
  const calls: { sig: string; signal: AbortSignal; ticketCurrent: () => boolean; done: Deferred<void> }[] = [];

  const startFetch = (sig: string) => {
    const start = scheduler.beginFetch(sig);
    if (!start) return;
    const done = deferred<void>();
    calls.push({
      sig,
      signal: start.ticket.signal,
      ticketCurrent: start.ticket.isCurrent,
      done,
    });
  };

  const sigA = "llm|auto|https://a.example.com|sk-1";
  const sigB = "llm|auto|https://b.example.com|sk-1";

  startFetch(sigA);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal.aborted, false);

  scheduler.onSignatureChanged();
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls[0].ticketCurrent(), false);
  assert.equal(scheduler.getInFlightSig(), "");

  startFetch(sigB);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].sig, sigB);
  assert.equal(calls[1].signal.aborted, false);
  assert.equal(scheduler.getInFlightSig(), sigB);

  // 旧请求 A 后返回，不得影响新请求 B
  calls[0].done.resolve();
  assert.equal(calls[0].ticketCurrent(), false);
  assert.equal(scheduler.getInFlightSig(), sigB);
  assert.equal(calls[1].ticketCurrent(), true);
});

test("关闭抽屉或切换类型清理后：待触发定时器不再执行且在途请求被中止", () => {
  const timers = createFakeTimers();
  const scheduler = createModelFetchScheduler(timers.adapter);
  let count = 0;

  const sig = "llm|auto|https://close.example.com|sk-1";
  scheduler.scheduleAuto({ open: true, canFetch: true, fetching: false, sig }, () => {
    count++;
  });
  assert.equal(scheduler.hasPendingTimer(), true);

  scheduler.dispose();
  assert.equal(scheduler.hasPendingTimer(), false);
  timers.advanceBy(DEFAULT_AUTO_FETCH_DELAY * 2);
  assert.equal(count, 0);

  // 再次排期 + 发起在途请求后 reset()，旧请求被中止且定时器取消
  const started = scheduler.beginFetch(sig);
  assert.ok(started);
  scheduler.reset();
  assert.equal(started.ticket.signal.aborted, true);
  assert.equal(started.ticket.isCurrent(), false);
  assert.equal(scheduler.getInFlightSig(), "");
  assert.equal(scheduler.getFetchedSig(), "");
});

test("失败也记录 fetchedSig 且不更新 modelsConnSig，避免自动重试死循环", () => {
  const timers = createFakeTimers();
  const scheduler = createModelFetchScheduler(timers.adapter);
  const sig = "llm|auto|https://fail.example.com|sk-1";
  const run = scheduler.beginFetch(sig);
  assert.ok(run);
  assert.equal(run.keepTested, false);

  scheduler.markFetched(sig, { updateModelsConn: false });
  scheduler.finishFetch(run.ticket);

  assert.equal(scheduler.getFetchedSig(), sig);
  assert.equal(scheduler.scheduleAuto({ open: true, canFetch: true, fetching: false, sig }, () => {}), false);

  // 手动再拉取同一失败签名时，keepTested 仍为 false（未成功过）
  const retry = scheduler.beginFetch(sig);
  assert.ok(retry);
  assert.equal(retry.keepTested, false);

  // 成功后再重拉同一签名，keepTested 为 true
  scheduler.markFetched(sig, { updateModelsConn: true });
  scheduler.finishFetch(retry.ticket);
  const refresh = scheduler.beginFetch(sig);
  assert.ok(refresh);
  assert.equal(refresh.keepTested, true);
});

test("新增态测试成功：无旧列表时不自动补拉，有旧列表且签名变化时补拉 1 次", () => {
  const scheduler = createModelFetchScheduler();
  const sig = "llm|auto|https://new.example.com|sk-1";

  const first = scheduler.markTestedSuccess(sig, false);
  assert.equal(first.shouldAutoFetch, false);
  assert.equal(scheduler.getFetchedSig(), sig);
  assert.equal(scheduler.isStaleList({ hasFetchedAt: false, isNew: true, hasOverrides: false, sig }), false);

  // 签名改到新地址且此前已拉取过旧列表：应触发一次补拉
  const sig2 = "llm|auto|https://new2.example.com|sk-1";
  scheduler.onSignatureChanged();
  assert.equal(scheduler.isStaleList({ hasFetchedAt: true, isNew: true, hasOverrides: false, sig: sig2 }), true);
  assert.equal(scheduler.markTestedSuccess(sig2, true).shouldAutoFetch, true);

  // 已在途时不再重复触发补拉
  const run = scheduler.beginFetch(sig2);
  assert.ok(run);
  assert.equal(scheduler.markTestedSuccess(sig2, true).shouldAutoFetch, false);
});

test("打开已有渠道 reset({ initialSig })：不主动拉取，修改连接字段后允许重新拉取", () => {
  const timers = createFakeTimers();
  const scheduler = createModelFetchScheduler(timers.adapter);
  const initialSig = "llm|auto|https://saved.example.com|";
  const nextSig = "llm|auto|https://saved2.example.com|";

  scheduler.reset({ initialSig });
  assert.equal(scheduler.scheduleAuto({ open: true, canFetch: true, fetching: false, sig: initialSig }, () => {}), false);

  scheduler.onSignatureChanged();
  let calls = 0;
  assert.equal(
    scheduler.scheduleAuto({ open: true, canFetch: true, fetching: false, sig: nextSig }, () => {
      calls++;
    }),
    true,
  );
  timers.advanceBy(DEFAULT_AUTO_FETCH_DELAY);
  assert.equal(calls, 1);
});
