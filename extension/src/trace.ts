import type { Trace, TraceEvent } from "./types";
export const hex = (n: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
export function newTrace(sessionId?: string): Trace {
  return {
    traceId: hex(16),
    operationId: crypto.randomUUID(),
    sessionId,
    spanId: hex(8),
  };
}
export function validTrace(t: unknown): t is Trace {
  const x = t as Trace;
  return (
    !!x &&
    /^[a-f0-9]{32}$/.test(x.traceId) &&
    !/^0+$/.test(x.traceId) &&
    /^[a-f0-9]{16}$/.test(x.spanId) &&
    !/^0+$/.test(x.spanId) &&
    typeof x.operationId === "string" &&
    x.operationId.length <= 80
  );
}
export function childTrace(t: Trace, extra: Partial<Trace> = {}): Trace {
  return { ...t, parentSpanId: t.spanId, spanId: hex(8), ...extra };
}
export function traceparent(t: Trace) {
  return `00-${t.traceId}-${t.spanId}-01`;
}
const strings = [
  "traceId",
  "operationId",
  "sessionId",
  "batchId",
  "spanId",
  "parentSpanId",
  "event",
  "phase",
  "outcome",
  "requestId",
  "providerRequestId",
  "reason",
  "resourceId",
  "source",
] as const;
const numbers = [
  "time",
  "durationMs",
  "queueMs",
  "status",
  "attempt",
  "items",
  "chars",
  "hits",
  "bytes",
  "compressedBytes",
] as const;
export function sanitizeTrace(input: TraceEvent): TraceEvent {
  const clean: Record<string, unknown> = {};
  for (const k of strings)
    if (typeof input[k] === "string") clean[k] = String(input[k]).slice(0, 160);
  for (const k of numbers)
    if (typeof input[k] === "number" && Number.isFinite(input[k]))
      clean[k] = input[k];
  return clean as unknown as TraceEvent;
}
export interface TraceSink {
  append(events: TraceEvent[]): Promise<void>;
  read(
    traceId?: string,
    batchId?: string,
    limit?: number,
    offset?: number,
  ): Promise<TraceEvent[]>;
  clear(): Promise<void>;
  stats?(): Record<string, number>;
}
export const DEFAULT_TRACE_FLUSH_INTERVAL = 8000;
const OP_END_EVENTS = new Set(["operation.end", "batch.complete"]);

export class TraceBuffer {
  private events: TraceEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastFlush = 0;
  private lastFailure = 0;
  private serial = Promise.resolve();
  dropped = 0;
  flushes = 0;
  constructor(
    private sink: TraceSink,
    private now = () => Date.now(),
    private interval = DEFAULT_TRACE_FLUSH_INTERVAL,
  ) {}
  private scheduleFlush(delayMs: number, force = false) {
    const wait = Math.max(0, delayMs);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush(force).catch(() => {});
    }, wait);
  }
  record(trace: Trace, event: string, fields: Partial<TraceEvent> = {}) {
    if (this.events.length >= 6000) {
      this.dropped++;
      return;
    }
    this.events.push(
      sanitizeTrace({
        ...trace,
        time: typeof fields.time === "number" ? fields.time : this.now(),
        event,
        phase: event.split(".")[0],
        outcome: "complete",
        ...fields,
      }),
    );
    // Flush shortly after an operation finishes (unless backing off from a failure),
    // otherwise debounce within 5–10s. Idle buffers never write.
    const inBackoff =
      this.lastFailure > 0 && this.now() < this.lastFailure + this.interval;
    if (OP_END_EVENTS.has(event) && !inBackoff) {
      this.scheduleFlush(1000, true);
    } else if (!this.timer) {
      this.scheduleFlush(Math.max(0, this.lastFlush + this.interval - this.now(), this.interval));
    }
  }
  recordBatch(
    items: { trace: Trace; event: string; fields?: Partial<TraceEvent> }[],
  ) {
    for (const item of items) {
      if (validTrace(item.trace) && typeof item.event === "string") {
        this.record(item.trace, item.event, item.fields || {});
      }
    }
  }
  async flush(force = false) {
    if (!this.events.length) return;
    const inBackoff =
      this.lastFailure > 0 && this.now() < this.lastFailure + this.interval;
    const delay = this.lastFlush + this.interval - this.now();
    if ((!force || inBackoff) && delay > 0) {
      if (!this.timer) this.scheduleFlush(delay);
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.lastFlush = this.now();
    const batch = this.events.splice(0);
    this.serial = this.serial
      .catch(() => {})
      .then(async () => {
        try {
          await this.sink.append(batch);
          this.lastFailure = 0;
          this.flushes++;
        } catch (e) {
          this.lastFailure = this.now();
          const available = Math.max(0, 6000 - this.events.length);
          if (available) this.events.unshift(...batch.slice(-available));
          this.dropped += Math.max(0, batch.length - available);
          throw e;
        }
      });
    try {
      await this.serial;
    } finally {
      if (this.events.length && !this.timer) {
        this.scheduleFlush(Math.max(1, this.lastFlush + this.interval - this.now()));
      }
    }
  }
  async readPage(
    traceId?: string,
    batchId?: string,
    limit?: number,
    offset = 0,
  ): Promise<{ events: TraceEvent[]; hasMore: boolean }> {
    await this.serial.catch(() => {});
    const cleanTraceId = traceId || undefined;
    const cleanBatchId = batchId || undefined;
    const bounded =
      limit == null ? undefined : Math.max(1, Math.min(200, Math.floor(limit)));
    const safeOffset = Math.max(0, Math.min(50000, Math.floor(offset) || 0));

    const pendingMatched = this.events.filter(
      (e) =>
        (!cleanTraceId || e.traceId === cleanTraceId) &&
        (!cleanBatchId || e.batchId === cleanBatchId),
    );

    if (bounded === undefined) {
      const rows = await this.sink.read(cleanTraceId, cleanBatchId);
      return { events: [...rows, ...pendingMatched], hasMore: false };
    }

    const P = pendingMatched.length;
    if (safeOffset < P) {
      const startInPending = Math.max(0, P - safeOffset - bounded);
      const endInPending = P - safeOffset;
      const fromPending = pendingMatched.slice(startInPending, endInPending);
      const hasOlderPending = startInPending > 0;
      const needFromSink = bounded - fromPending.length;

      if (needFromSink === 0) {
        if (hasOlderPending) return { events: fromPending, hasMore: true };
        const probe = await this.sink.read(cleanTraceId, cleanBatchId, 1, 0);
        return { events: fromPending, hasMore: probe.length > 0 };
      }

      // Probe 1 extra row from sink to determine hasMore accurately (Q-02).
      const sinkRows = await this.sink.read(
        cleanTraceId,
        cleanBatchId,
        needFromSink + 1,
        0,
      );
      const hasMore = sinkRows.length > needFromSink;
      const takenSink = hasMore ? sinkRows.slice(1) : sinkRows;
      return { events: [...takenSink, ...fromPending], hasMore };
    }

    const idbOffset = safeOffset - P;
    if (this.sink.read.length >= 4) {
      const sinkRows = await this.sink.read(
        cleanTraceId,
        cleanBatchId,
        bounded + 1,
        idbOffset,
      );
      const hasMore = sinkRows.length > bounded;
      const events = hasMore ? sinkRows.slice(1) : sinkRows;
      return { events, hasMore };
    }

    // Fallback for custom test mocks implementing 3-arg read(traceId, batchId, limit)
    const rows = await this.sink.read(
      cleanTraceId,
      cleanBatchId,
      bounded + idbOffset + 1,
    );
    const total = rows.length;
    const end = Math.max(0, total - idbOffset);
    const start = Math.max(0, end - bounded);
    return { events: rows.slice(start, end), hasMore: start > 0 };
  }
  async read(traceId?: string, batchId?: string, limit?: number, offset = 0) {
    const page = await this.readPage(traceId, batchId, limit, offset);
    return page.events;
  }
  async clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.serial.catch(() => {});
    this.events = [];
    await this.sink.clear();
  }
  stats() {
    return {
      pending: this.events.length,
      dropped: this.dropped,
      flushes: this.flushes,
      ...this.sink.stats?.(),
    };
  }
}
