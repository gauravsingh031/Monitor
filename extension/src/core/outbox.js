// Persistent, bounded, ordered event queue. One storage key per event so appends and acks are O(1) writes
// and a service-worker kill can never corrupt the queue. It also owns the per-instance sequence counter, so
// `seq` is gap-free and strictly increasing for as long as the queue is not overflowing.

const META = 'ob:meta';
const key = seq => 'ob:' + String(seq).padStart(12, '0');

export class Outbox {
  /** @param storage chrome.storage.local-like (promise API)  @param {{maxEvents?: number}} [opts] */
  constructor(storage, { maxEvents = 5000 } = {}) {
    this.storage = storage;
    this.maxEvents = maxEvents;
    this.meta = { nextSeq: 1, head: 1, dropped: 0 };
  }

  async init() {
    const got = await this.storage.get(META);
    if (got[META]) this.meta = got[META];
  }

  get pending() { return this.meta.nextSeq - this.meta.head; }
  get dropped() { return this.meta.dropped; }

  /** Assigns the next seq, persists the event, and drops the OLDEST events when over capacity. */
  async append(event) {
    const seq = this.meta.nextSeq;
    const stored = { ...event, seq };
    const meta = { ...this.meta, nextSeq: seq + 1 };
    const evicted = [];
    while (meta.nextSeq - meta.head > this.maxEvents) {
      evicted.push(key(meta.head));
      meta.head++;
      meta.dropped++;
    }
    await this.storage.set({ [key(seq)]: stored, [META]: meta });
    this.meta = meta;
    if (evicted.length) await this.storage.remove(evicted);
    return stored;
  }

  /** Oldest-first slice of un-acked events. */
  async peek(limit = 100) {
    const end = Math.min(this.meta.nextSeq, this.meta.head + limit);
    const keys = [];
    for (let s = this.meta.head; s < end; s++) keys.push(key(s));
    if (!keys.length) return [];
    const got = await this.storage.get(keys);
    return keys.map(k => got[k]).filter(Boolean);
  }

  /** Removes everything up to and including `ackedSeq` (idempotent; older acks are ignored). */
  async ack(ackedSeq) {
    const upTo = Math.min(ackedSeq, this.meta.nextSeq - 1);
    if (upTo < this.meta.head) return;
    const keys = [];
    for (let s = this.meta.head; s <= upTo; s++) keys.push(key(s));
    const meta = { ...this.meta, head: upTo + 1 };
    await this.storage.set({ [META]: meta });
    this.meta = meta;
    await this.storage.remove(keys);
  }
}
