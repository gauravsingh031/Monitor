import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionEngine, MAX_GAP_MS } from '../src/core/session-engine.js';

const tgt = (tabId, domain, url = null, windowId = 1) => ({ tabId, windowId, domain, url });
const types = r => r.events.map(e => e.eventType);
let n = 0;
const mk = () => new SessionEngine({ newId: () => 's' + ++n });

test('activation opens a session and a segment; switching closes exactly the previous one', () => {
  const e = mk();
  assert.deepEqual(types(e.apply(tgt(1, 'a.com'), 1000, 'x')), ['SESSION_STARTED', 'TAB_ACTIVATED']);
  const r = e.apply(tgt(2, 'b.com'), 6000, 'tab_switch');
  assert.deepEqual(types(r), ['TAB_DEACTIVATED', 'TAB_ACTIVATED']);
  assert.equal(r.events[0].durationMs, 5000);
  assert.deepEqual(r.segments, [{ domain: 'a.com', startedAt: 1000, endedAt: 6000, estimated: false }]);
});

test('re-applying the same target is a no-op (duplicate events never double count)', () => {
  const e = mk();
  e.apply(tgt(1, 'a.com'), 0, 'x');
  for (let t = 1; t < 5; t++) { const r = e.apply(tgt(1, 'a.com'), t * 1000, 'dup'); assert.equal(r.events.length, 0); assert.equal(r.segments.length, 0); }
});

test('there is never more than one open segment (no overlapping sessions)', () => {
  const e = mk(); let open = 0, total = 0;
  const script = [[tgt(1, 'a.com'), 0], [tgt(2, 'b.com'), 100], [tgt(3, 'c.com'), 250], [null, 400], [tgt(1, 'a.com'), 500], [tgt(1, 'a2.com'), 900], [null, 1000]];
  let segs = [];
  for (const [t, at] of script) { const r = e.apply(t, at, 'x'); segs.push(...r.segments); }
  segs.sort((a, b) => a.startedAt - b.startedAt);
  for (let i = 1; i < segs.length; i++) assert.ok(segs[i].startedAt >= segs[i - 1].endedAt, 'segments overlap');
  assert.equal(segs.reduce((s, x) => s + x.endedAt - x.startedAt, 0), 400 + 500);
});

test('same-tab navigation emits URL_CHANGED with previous page duration and keeps the session', () => {
  const e = mk();
  e.apply(tgt(1, 'a.com'), 0, 'x');
  const r = e.apply(tgt(1, 'b.com'), 7000, 'navigation');
  assert.deepEqual(types(r), ['URL_CHANGED']);
  assert.equal(r.events[0].previousDomain, 'a.com');
  assert.equal(r.events[0].durationMs, 7000);
  assert.equal(e.segment.startedAt, 7000);
});

test('tabClosed reports only the tracked tab and keeps the session open', () => {
  const e = mk();
  e.apply(tgt(1, 'a.com'), 0, 'x');
  assert.equal(e.tabClosed(99, 10).events.length, 0);
  const r = e.tabClosed(1, 4000);
  assert.deepEqual(types(r), ['TAB_CLOSED', 'TAB_DEACTIVATED']);
  assert.ok(e.session && !e.segment);
  assert.deepEqual(types(e.apply(tgt(2, 'b.com'), 4100, 'tab_closed')), ['TAB_ACTIVATED']);
});

test('idle back-dating ends the segment in the past and flags it ESTIMATED', () => {
  const e = mk();
  e.apply(tgt(1, 'a.com'), 0, 'x');
  const r = e.apply(null, 200_000, 'idle', { endAt: 140_000, estimated: true });
  assert.equal(r.events[0].durationMs, 140_000);
  assert.equal(r.events[0].dataQuality, 'ESTIMATED');
  assert.equal(r.events[0].at, 140_000);
  assert.equal(r.events.at(-1).eventType, 'SESSION_ENDED');
});

test('back-dating before the segment started never yields negative time', () => {
  const e = mk();
  e.apply(tgt(1, 'a.com'), 100_000, 'x');
  const r = e.apply(null, 110_000, 'idle', { endAt: 50_000, estimated: true });
  assert.equal(r.events[0].durationMs, 0);
});

test('reconcile: large gap (sleep/crash) closes at lastSeenAt, estimated, then restarts at now', () => {
  const e = mk();
  e.apply(tgt(1, 'a.com'), 0, 'x');
  e.reconcile(tgt(1, 'a.com'), 30_000, 'heartbeat');
  const r = e.reconcile(tgt(1, 'a.com'), 30_000 + MAX_GAP_MS + 1, 'heartbeat');
  assert.deepEqual(types(r), ['TAB_DEACTIVATED', 'SESSION_ENDED', 'SESSION_STARTED', 'TAB_ACTIVATED']);
  assert.equal(r.events[0].durationMs, 30_000); // not 30 s + gap
  assert.equal(r.events[0].dataQuality, 'ESTIMATED');
});

test('reconcile: small gap with same target continues without events (worker restart)', () => {
  const e = mk();
  e.apply(tgt(1, 'a.com'), 0, 'x');
  assert.equal(e.reconcile(tgt(1, 'a.com'), 20_000, 'worker_restart').events.length, 0);
  assert.equal(e.segment.startedAt, 0);
});

test('reconcile: unwitnessed change is recorded as estimated', () => {
  const e = mk();
  e.apply(tgt(1, 'a.com'), 0, 'x');
  const r = e.reconcile(tgt(2, 'b.com'), 20_000, 'heartbeat');
  assert.equal(r.events[0].dataQuality, 'ESTIMATED');
});

test('reconcile: forceClose (browser restart) never continues the old segment even if ids collide', () => {
  const e = mk();
  e.apply(tgt(1, 'a.com'), 0, 'x');
  e.reconcile(tgt(1, 'a.com'), 10_000, 'heartbeat');
  const r = e.reconcile(tgt(1, 'a.com'), 12_000, 'startup', { forceClose: true });
  assert.equal(r.events[0].reason, 'browser_restart');
  assert.equal(r.events[0].durationMs, 10_000);
  assert.equal(e.segment.startedAt, 12_000);
});

test('clock moving backwards never produces negative durations', () => {
  const e = mk();
  e.apply(tgt(1, 'a.com'), 100_000, 'x');
  const r = e.reconcile(tgt(1, 'a.com'), 50_000, 'heartbeat');
  for (const ev of r.events) if (ev.durationMs !== undefined) assert.ok(ev.durationMs >= 0);
  for (const s of r.segments) assert.ok(s.endedAt >= s.startedAt);
});

test('snapshot round-trips (persistence across worker restarts)', () => {
  const e = mk();
  e.apply(tgt(1, 'a.com'), 0, 'x');
  const e2 = new SessionEngine({ state: e.snapshot() });
  assert.deepEqual(e2.snapshot(), e.snapshot());
  assert.equal(e2.apply(tgt(2, 'b.com'), 5000, 'tab_switch').events[0].durationMs, 5000);
});
