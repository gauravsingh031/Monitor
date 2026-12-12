// Drains the Outbox through a transport: in order, in bounded batches, with backoff when the app is away.
// Safe to retry: the receiver de-duplicates on (instanceId, seq), and an event is only removed from the
// outbox after the receiver acknowledged it.

export const BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000, 300_000];

export class Dispatcher {
  #inflight = null;
  #timer = null;

  constructor({
    outbox, transport, instanceId, clock = () => Date.now(), batchSize = 100, debounceMs = 1500,
    setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id), onStatus = () => {},
  }) {
    Object.assign(this, { outbox, transport, instanceId, clock, batchSize, debounceMs, setTimer, clearTimer, onStatus });
    this.status = { state: 'unknown', lastError: null, lastErrorCode: null, lastSuccessAt: null, failures: 0, nextAttemptAt: 0 };
  }

  /** Request a flush soon (coalesces bursts of events). */
  kick(delay = this.debounceMs) {
    if (this.#timer !== null) return;
    this.#timer = this.setTimer(() => { this.#timer = null; this.flush().catch(() => {}); }, delay);
  }

  /** Sends everything pending. Resolves when drained or after the first failure. Never throws. */
  flush({ force = false } = {}) {
    if (this.#inflight) return this.#inflight;
    if (!force && this.clock() < this.status.nextAttemptAt) return Promise.resolve();
    if (this.outbox.pending === 0) return Promise.resolve();
    this.#inflight = this.#drain().finally(() => { this.#inflight = null; });
    return this.#inflight;
  }

  /** Connection test (used by the options page). Does not require pending events. */
  async checkConnection() {
    try {
      const hello = await this.transport.open();
      await this.#syncWithReceiver(hello);
      this.#succeeded();
    } catch (e) {
      this.#failed(e);
    }
    return this.snapshot();
  }

  snapshot() { return { ...this.status, pending: this.outbox.pending, dropped: this.outbox.dropped }; }

  async #drain() {
    try {
      await this.#syncWithReceiver(await this.transport.open());
      while (this.outbox.pending > 0) {
        const events = await this.outbox.peek(this.batchSize);
        if (events.length === 0) { await this.outbox.ack(this.outbox.meta.nextSeq - 1); break; } // evicted by storage; nothing to send
        // baseSeq = lowest seq we can still deliver; anything below is lost forever and the receiver records the gap.
        const reply = await this.transport.send({ instanceId: this.instanceId, baseSeq: events[0].seq, events });
        if (!(reply.ackedSeq >= events[0].seq)) throw new Error('Receiver did not accept the batch');
        await this.outbox.ack(reply.ackedSeq);
      }
      this.#succeeded();
    } catch (e) {
      this.#failed(e);
    }
  }

  /** The receiver tells us its highest stored seq; drop what it already has (e.g. ack lost to a worker kill). */
  async #syncWithReceiver(hello) {
    if (Number.isFinite(hello?.lastSeq) && hello.lastSeq >= this.outbox.meta.head) await this.outbox.ack(hello.lastSeq);
  }

  #succeeded() {
    this.status = { ...this.status, state: 'connected', lastError: null, lastErrorCode: null, failures: 0, nextAttemptAt: 0, lastSuccessAt: this.clock() };
    this.onStatus(this.snapshot());
  }

  #failed(error) {
    const failures = this.status.failures + 1;
    const delay = BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)];
    this.status = {
      ...this.status, state: 'unavailable', failures, lastError: String(error?.message ?? error),
      lastErrorCode: error?.code ?? null, nextAttemptAt: this.clock() + delay,
    };
    try { this.transport.close(); } catch { /* ignore */ }
    this.onStatus(this.snapshot());
    if (delay <= 30_000) this.kick(delay); // short retries via timer; longer ones ride the 30 s heartbeat alarm
  }
}
