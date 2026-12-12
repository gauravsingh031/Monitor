import test from 'node:test';
import assert from 'node:assert/strict';
import { Outbox } from '../src/core/outbox.js';
import { Dispatcher, BACKOFF_MS } from '../src/core/dispatcher.js';
import { MemoryStorage, FakeReceiver } from './helpers/fakes.js';

const ev = n => ({ eventId: 'e' + n, eventType: 'TAB_ACTIVATED' });
const mkDispatcher = (outbox, receiver, now = { t: 0 }) => new Dispatcher({
  outbox, transport: receiver.transport('i1'), instanceId: 'i1', clock: () => now.t, setTimer: () => 0, clearTimer: () => {}, batchSize: 3,
});

test('outbox assigns gap-free increasing seq and survives restart', async () => {
  const s = new MemoryStorage();
  let o = new Outbox(s); await o.init();
  for (let i = 0; i < 3; i++) await o.append(ev(i));
  o = new Outbox(s); await o.init();
  assert.equal((await o.append(ev(3))).seq, 4);
  assert.deepEqual((await o.peek(10)).map(e => e.seq), [1, 2, 3, 4]);
});

test('outbox is bounded: oldest events are dropped and counted', async () => {
  const o = new Outbox(new MemoryStorage(), { maxEvents: 3 }); await o.init();
  for (let i = 0; i < 10; i++) await o.append(ev(i));
  assert.equal(o.pending, 3);
  assert.equal(o.dropped, 7);
  assert.deepEqual((await o.peek(10)).map(e => e.seq), [8, 9, 10]);
});

test('ack removes delivered events, is idempotent and ignores stale acks', async () => {
  const s = new MemoryStorage(); const o = new Outbox(s); await o.init();
  for (let i = 0; i < 5; i++) await o.append(ev(i));
  await o.ack(3); await o.ack(2); await o.ack(3);
  assert.deepEqual((await o.peek(10)).map(e => e.seq), [4, 5]);
  assert.equal([...s.data.keys()].filter(k => k.startsWith('ob:0')).length, 2);
});

test('dispatcher delivers in order across several batches', async () => {
  const o = new Outbox(new MemoryStorage()); await o.init(); const r = new FakeReceiver();
  for (let i = 0; i < 8; i++) await o.append(ev(i));
  await mkDispatcher(o, r).flush();
  assert.deepEqual(r.events('i1').map(e => e.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(o.pending, 0);
});

test('app unavailable: events stay buffered, status reports it, backoff gates retries, then everything arrives once', async () => {
  const o = new Outbox(new MemoryStorage()); await o.init(); const r = new FakeReceiver(); const now = { t: 1000 };
  const d = mkDispatcher(o, r, now);
  r.online = false;
  for (let i = 0; i < 4; i++) await o.append(ev(i));
  await d.flush();
  assert.equal(d.status.state, 'unavailable');
  assert.equal(o.pending, 4);
  const failures = d.status.failures;
  await d.flush();                                      // inside backoff window: must not even try
  assert.equal(d.status.failures, failures);
  r.online = true; now.t += BACKOFF_MS[0] + 1;
  await d.flush();
  assert.equal(d.status.state, 'connected');
  assert.deepEqual(r.events('i1').map(e => e.seq), [1, 2, 3, 4]);
  assert.equal(o.pending, 0);
});

test('lost ack: batch is stored by the receiver but the extension retries; receiver dedupes', async () => {
  const o = new Outbox(new MemoryStorage()); await o.init(); const r = new FakeReceiver(); const now = { t: 0 };
  const d = mkDispatcher(o, r, now);
  for (let i = 0; i < 3; i++) await o.append(ev(i));
  r.loseNextAck = true;
  await d.flush();
  assert.equal(o.pending, 3);                            // not acked => not removed
  await d.flush({ force: true });                        // handshake lastSeq=3 trims the outbox
  assert.equal(o.pending, 0);
  assert.deepEqual(r.events('i1').map(e => e.seq), [1, 2, 3]);
});

test('overflow while offline: receiver is told which events were lost instead of stalling', async () => {
  const o = new Outbox(new MemoryStorage(), { maxEvents: 4 }); await o.init(); const r = new FakeReceiver();
  const d = mkDispatcher(o, r);
  r.online = false;
  for (let i = 0; i < 10; i++) await o.append(ev(i));
  await d.flush(); r.online = true;
  await d.flush({ force: true });
  assert.deepEqual(r.gaps, [[1, 6]]);
  assert.deepEqual(r.events('i1').map(e => e.seq), [7, 8, 9, 10]);
});

test('checkConnection works without pending events', async () => {
  const o = new Outbox(new MemoryStorage()); await o.init(); const r = new FakeReceiver();
  const d = mkDispatcher(o, r);
  assert.equal((await d.checkConnection()).state, 'connected');
  r.online = false;
  assert.equal((await d.checkConnection()).state, 'unavailable');
});
