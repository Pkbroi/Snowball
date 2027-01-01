/**
 * WorkerChannel — bounded concurrency + queue-aware timeouts for one
 * Web Worker (round 15, night scan M7).
 *
 * Before: every call was posted to the worker immediately (unbounded
 * concurrent decodes — 24 chart derivations meant 24 live bitmaps in
 * the worker), and each call's timeout started at CALL time, so time
 * spent queued behind other work counted against it. One slow call
 * timing out terminated the worker and rejected EVERY pending call,
 * whose callers then fell back to main-thread decoding all at once
 * (the decode storm). Measured: 24 concurrent deriveAll of a
 * 2400x1400 chart -> 0/24 succeeded, all killed at the 10s timeout.
 *
 * Now:
 *  - At most `maxConcurrent` calls are dispatched; the rest queue FIFO
 *    in the main thread (payloads are Blobs — cheap handles, no bytes
 *    copied until dispatch).
 *  - A call's timeout starts when it is DISPATCHED, never while queued.
 *  - Heartbeat messages ({id, heartbeat:true}) reset the inactivity
 *    deadline, so a long-but-alive job (large backup parse) is not
 *    killed by a fixed cap; an absolute cap still bounds it.
 *  - A timeout rejects ONLY that call (err.code 'WORKER_TIMEOUT'),
 *    terminates the stuck worker, and RE-DISPATCHES the other active
 *    calls to a fresh worker (their payloads are cloneable). Queued
 *    calls are untouched. A call whose payload was transferred
 *    (non-replayable) is rejected instead of re-dispatched.
 *  - A worker error/crash re-dispatches active calls once; a second
 *    crash rejects them (err.code 'WORKER_ERROR') instead of looping.
 *  - No worker available at all rejects immediately with
 *    err.code 'NO_WORKER', so callers can take their fallback path
 *    without queueing behind a worker that will never exist.
 *  - Round 28 C7: the queue itself is bounded (maxQueue). Producers
 *    are bounded today, but a future bulk producer — or repeated
 *    backup parses, whose transferred ArrayBuffers are real bytes —
 *    could queue unbounded promises/buffers behind a stuck worker
 *    (timeouts start only at dispatch). Overflow rejects at call
 *    time with err.code 'WORKER_QUEUE_FULL'; re-queued active calls
 *    (crash/timeout re-dispatch) never count against the bound.
 */
export class WorkerChannel {
  constructor({ createWorker, maxConcurrent = 2, maxQueue = 128, timeoutMs = 10000, name = 'worker' }) {
    this.createWorker = createWorker;
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.maxQueue = Math.max(0, maxQueue);
    this.timeoutMs = timeoutMs;
    this.name = name;
    this.worker = null;
    this.seq = 0;
    this.queue = []; // FIFO of entries waiting for a slot
    this.active = new Map(); // id -> entry dispatched to the worker
    this.stats = {
      dispatched: 0, completed: 0, timedOut: 0, redispatched: 0,
      peakActive: 0, peakQueued: 0, queueFull: 0,
    };
  }

  getStats() {
    return {
      name: this.name,
      maxConcurrent: this.maxConcurrent,
      maxQueue: this.maxQueue,
      active: this.active.size,
      queued: this.queue.length,
      ...this.stats,
    };
  }

  /** One round trip. opts: { timeoutMs, transfer, heartbeatTimeoutMs,
   *  absoluteTimeoutMs }. Resolves with the worker's reply object. */
  call(payload, opts = {}) {
    return new Promise((resolve, reject) => {
      // Bounded queue (C7): only reject when every slot is busy AND
      // the waiting line is full — a call that can dispatch now is
      // never turned away, whatever maxQueue is.
      if (this.active.size >= this.maxConcurrent && this.queue.length >= this.maxQueue) {
        this.stats.queueFull++;
        const err = new Error(`${this.name} queue full`);
        err.code = 'WORKER_QUEUE_FULL';
        reject(err);
        return;
      }
      const entry = {
        id: 0, payload, opts, resolve, reject,
        timer: null, absoluteTimer: null, attempts: 0, settled: false,
      };
      this.queue.push(entry);
      this.stats.peakQueued = Math.max(this.stats.peakQueued, this.queue.length);
      this.pump();
    });
  }

  ensureWorker() {
    if (this.worker) return this.worker;
    let worker = null;
    try { worker = this.createWorker(); } catch { worker = null; }
    if (!worker) return null;
    this.worker = worker;
    worker.onmessage = (e) => {
      if (this.worker !== worker) return; // a terminated predecessor
      const data = e.data || {};
      const entry = this.active.get(data.id);
      if (!entry) return;
      if (data.heartbeat) { this.armInactivityTimer(entry); return; }
      this.settle(entry, () => entry.resolve(data));
      this.stats.completed++;
      this.pump();
    };
    worker.onerror = () => {
      if (this.worker !== worker) return;
      this.worker = null;
      try { worker.terminate(); } catch { /* already gone */ }
      this.requeueActive('WORKER_ERROR', `${this.name} error`);
      this.pump();
    };
    return worker;
  }

  pump() {
    while (this.queue.length > 0 && this.active.size < this.maxConcurrent) {
      const worker = this.ensureWorker();
      if (!worker) {
        // No worker will ever exist (jsdom / unsupported): fail the
        // whole queue at once so callers fall back immediately.
        const err = new Error(`no ${this.name}`);
        err.code = 'NO_WORKER';
        for (const entry of this.queue.splice(0)) {
          entry.settled = true;
          entry.reject(err);
        }
        return;
      }
      const entry = this.queue.shift();
      this.dispatch(worker, entry);
    }
  }

  dispatch(worker, entry) {
    entry.id = ++this.seq;
    entry.attempts++;
    this.active.set(entry.id, entry);
    this.stats.dispatched++;
    this.stats.peakActive = Math.max(this.stats.peakActive, this.active.size);
    this.armInactivityTimer(entry);
    const absolute = entry.opts.absoluteTimeoutMs;
    if (absolute && !entry.absoluteTimer) {
      entry.absoluteTimer = setTimeout(() => this.onTimeout(entry, 'absolute'), absolute);
    }
    try {
      if (entry.opts.transfer) worker.postMessage({ id: entry.id, ...entry.payload }, entry.opts.transfer);
      else worker.postMessage({ id: entry.id, ...entry.payload });
    } catch (err) {
      this.settle(entry, () => entry.reject(err));
      this.pump();
    }
  }

  armInactivityTimer(entry) {
    if (entry.timer) clearTimeout(entry.timer);
    const ms = entry.opts.heartbeatTimeoutMs ?? entry.opts.timeoutMs ?? this.timeoutMs;
    entry.timer = setTimeout(() => this.onTimeout(entry, 'inactivity'), ms);
  }

  settle(entry, fn) {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.absoluteTimer) clearTimeout(entry.absoluteTimer);
    this.active.delete(entry.id);
    fn();
  }

  onTimeout(entry, kind) {
    if (entry.settled || !this.active.has(entry.id)) return;
    this.stats.timedOut++;
    const err = new Error(`${this.name} timeout`);
    err.code = 'WORKER_TIMEOUT';
    err.timeoutKind = kind;
    // The worker is stuck (or too slow): terminate it so the next
    // dispatch gets a fresh one. Only THIS call fails; the other
    // active calls are re-dispatched, queued calls never noticed.
    const worker = this.worker;
    this.worker = null;
    this.settle(entry, () => entry.reject(err));
    if (worker) { try { worker.terminate(); } catch { /* gone */ } }
    this.requeueActive('WORKER_TIMEOUT', `${this.name} timeout`);
    this.pump();
  }

  /** Active calls whose worker died: re-queue at the front for a fresh
   *  worker, unless the payload cannot be replayed (transferred
   *  buffer already detached) or it already crashed once. */
  requeueActive(code, message) {
    const stranded = [...this.active.values()];
    this.active.clear();
    const retry = [];
    for (const entry of stranded) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      const replayable = !entry.opts.transfer;
      if (replayable && entry.attempts < 2 && !entry.settled) {
        this.stats.redispatched++;
        retry.push(entry);
      } else if (!entry.settled) {
        entry.settled = true;
        if (entry.absoluteTimer) clearTimeout(entry.absoluteTimer);
        const err = new Error(message);
        err.code = code;
        entry.reject(err);
      }
    }
    this.queue = [...retry, ...this.queue];
  }
}
