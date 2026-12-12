import test from 'node:test';
import assert from 'node:assert/strict';
import { StatsStore, dayKey, datesForRange } from '../src/core/stats.js';
const dayKeys = datesForRange;
import { summarize, hourlySeries, dailySeries, toCsv } from '../src/ui/dashboard-model.js';
import { Harness, simple, MemoryStorage } from './helpers/fakes.js';

const S = 1000, MIN = 60 * S;
const at = (d, h, m = 0, s = 0) => new Date(2026, 11, d, h, m, s).getTime();

test('stats: a segment is split per local hour and per day, totals stay exact', async () => {
  const st = new StatsStore(new MemoryStorage());
  await st.addSegment({ domain: 'a.com', startedAt: at(12, 23, 30), endedAt: at(13, 1, 15), estimated: false });
  const [d12, d13] = await st.getRange(at(13, 12), 2);
  assert.equal(d12.hours[23], 30 * MIN);
  assert.equal(d13.hours[0], 60 * MIN);
  assert.equal(d13.hours[1], 15 * MIN);
  assert.equal(d12.totalMs + d13.totalMs, 105 * MIN);
  assert.equal(d13.domains['a.com'], 75 * MIN);
});

test('stats: getRange always returns N days oldest-first, with empty days, and merges the live segment in memory only', async () => {
  const storage = new MemoryStorage(); const st = new StatsStore(storage);
  const now = at(12, 15);
  const days = await st.getRange(now, 7, { domain: 'live.com', startedAt: at(12, 14), endedAt: now });
  assert.equal(days.length, 7);
  assert.equal(days[0].date, dayKey(now - 6 * 86_400_000));
  assert.equal(days.at(-1).totalMs, 60 * MIN);
  assert.equal(days.at(-1).hours[14], 60 * MIN);
  assert.equal(days.slice(0, 6).every(d => d.totalMs === 0), true);
  assert.equal((await st.getDay(now)).totalMs, 0); // nothing persisted
});

test('stats: records written by the previous version (no hours array) are upgraded, not crashed on', async () => {
  const storage = new MemoryStorage();
  await storage.set({ ['stats:' + dayKey(at(12, 9))]: { totalMs: 5000, estimatedMs: 0, domains: { 'old.com': 5000 } } });
  const st = new StatsStore(storage);
  await st.addSegment({ domain: 'old.com', startedAt: at(12, 10), endedAt: at(12, 10, 0, 10), estimated: true });
  const d = await st.getDay(at(12, 9));
  assert.equal(d.totalMs, 15_000); assert.equal(d.estimatedMs, 10_000); assert.equal(d.hours[10], 10_000);
});

test('stats: retention keeps 90 days', async () => {
  const storage = new MemoryStorage(); const st = new StatsStore(storage); const now = at(12, 12);
  await storage.set({ ['stats:' + dayKey(now - 89 * 86_400_000)]: { totalMs: 1 }, ['stats:' + dayKey(now - 120 * 86_400_000)]: { totalMs: 1 } });
  await st.prune(now);
  assert.deepEqual([...storage.data.keys()], ['stats:' + dayKey(now - 89 * 86_400_000)]);
});

test('model: summarize ranks sites, shares sum to 1, estimated share and averages are right', () => {
  const days = [
    { date: '2026-12-11', totalMs: 3 * MIN, estimatedMs: MIN, domains: { 'a.com': 2 * MIN, 'b.com': MIN }, hours: [] },
    { date: '2026-12-12', totalMs: 5 * MIN, estimatedMs: 0, domains: { 'b.com': 4 * MIN, 'c.com': MIN }, hours: [] },
    { date: '2026-12-13', totalMs: 0, estimatedMs: 0, domains: {}, hours: [] },
  ];
  const s = summarize(days);
  assert.equal(s.totalMs, 8 * MIN);
  assert.deepEqual(s.sites.map(x => x.domain), ['b.com', 'a.com', 'c.com']);
  assert.equal(s.topSite, 'b.com');
  assert.ok(Math.abs(s.sites.reduce((a, x) => a + x.share, 0) - 1) < 1e-9);
  assert.equal(s.estimatedShare, 1 / 8);
  assert.equal(s.activeDays, 2); assert.equal(s.avgPerActiveDayMs, 4 * MIN);
  const empty = summarize([]); assert.equal(empty.topSite, null); assert.equal(empty.totalMs, 0);
});

test('model: series shapes', () => {
  const day = { date: '2026-12-12', totalMs: 9, hours: Array.from({ length: 24 }, (_, i) => i) };
  assert.equal(hourlySeries(day).length, 24);
  assert.equal(hourlySeries(day)[7].label, '07');
  assert.deepEqual(dailySeries([day]), [{ label: '12-12', title: '2026-12-12', ms: 9 }]);
});

test('model: CSV is escaped and safe against spreadsheet formula injection', () => {
  const csv = toCsv([{ date: '2026-12-12', domains: { 'a.com': 90_000, '=cmd|x': 60_000, 'we,ird.com': 6000 } }]);
  assert.equal(csv.split('\n')[0], 'date,domain,minutes');
  assert.ok(csv.includes('2026-12-12,a.com,1.50'));
  assert.ok(csv.includes("'=cmd|x"));
  assert.ok(csv.includes('"we,ird.com"'));
});

test('tracker.getDashboard: includes the still-open segment, clamps the range, reports status', async () => {
  const h = await new Harness({ browser: simple() }).boot();
  await h.focus(1);
  await h.advance(90 * S).activate(1, 12);
  await h.advance(30 * S);
  const d = await h.tracker.getDashboard(7);
  assert.equal(d.days.length, 7);
  const today = d.days.at(-1);
  assert.equal(today.domains['github.com'], 90 * S);
  assert.equal(today.domains['docs.rs'], 30 * S);   // live, not yet closed
  assert.equal(today.totalMs, 120 * S);
  assert.equal(d.status, 'tracking');
  assert.equal((await h.tracker.getDashboard(100000)).days.length, 90);
  assert.equal((await h.tracker.getDashboard('junk')).days.length, 7);
});

// ---------- deletion ----------
const withData = async () => {
  const storage = new MemoryStorage(); const st = new StatsStore(storage); const now = at(12, 15);
  await st.addSegment({ domain: 'a.com', startedAt: at(11, 10), endedAt: at(11, 10, 30), estimated: false });
  await st.addSegment({ domain: 'b.com', startedAt: at(11, 10, 30), endedAt: at(11, 11), estimated: true });
  await st.addSegment({ domain: 'a.com', startedAt: at(12, 9), endedAt: at(12, 9, 20), estimated: false });
  return { storage, st, now };
};

test('delete site: only that site disappears, totals stay exact, hourly/estimated are reduced proportionally', async () => {
  const { st, now } = await withData();
  await st.deleteDomain('b.com', dayKeys(now, 7), now);
  const [d11, d12] = await st.getRange(now, 2);
  assert.deepEqual(Object.keys(d11.domains), ['a.com']);
  assert.equal(d11.totalMs, 30 * MIN);
  assert.equal(d11.estimatedMs, 0);                 // b.com was the estimated part
  assert.equal(d11.hours[10], 30 * MIN);
  assert.equal(d12.totalMs, 20 * MIN);              // other days untouched
});

test('delete site leaving nothing removes the empty day', async () => {
  const { st, storage, now } = await withData();
  await st.deleteDomain('a.com', dayKeys(now, 1), now);        // only today
  assert.equal([...storage.data.keys()].some(k => k === 'stats:' + dayKey(now)), false);
  assert.equal((await st.getRange(now, 2))[0].totalMs, 60 * MIN); // yesterday kept
});

test('delete period only touches the chosen days; delete all removes everything', async () => {
  const { st, now } = await withData();
  await st.deleteDays(dayKeys(now, 1), now);
  const [d11, d12] = await st.getRange(now, 2);
  assert.equal(d11.totalMs, 60 * MIN); assert.equal(d12.totalMs, 0);
  await st.deleteAll(now);
  assert.equal((await st.getRange(now, 7)).every(d => d.totalMs === 0), true);
});

test('time that was already running before a deletion is not resurrected when the visit ends', async () => {
  const h = await new Harness({ browser: simple() }).boot();
  await h.focus(1);
  await h.advance(60 * S);
  await h.tracker.deleteStats({ scope: 'site', domain: 'github.com', days: 1 });
  assert.equal((await h.tracker.getDashboard(1)).days[0].totalMs, 0);   // live time hidden too
  assert.equal((await h.tracker.getState()).todayMs, 0);
  await h.advance(30 * S).activate(1, 12);                              // visit ends: only the 30 s after deletion count
  const d = (await h.tracker.getDashboard(1)).days[0];
  assert.equal(d.domains['github.com'], 30 * S);
  await h.advance(10 * S).blur();
  assert.equal((await h.stats.getDay(h.now)).totalMs, 40 * S);          // 30 s github + 10 s docs
});

test('delete all while tracking: everything before now is gone, later time counts again', async () => {
  const h = await new Harness({ browser: simple() }).boot();
  await h.focus(1);
  await h.advance(60 * S).activate(1, 12);
  await h.advance(20 * S);
  await h.tracker.deleteStats({ scope: 'all' });
  assert.equal((await h.tracker.getDashboard(30)).days.reduce((s, d) => s + d.totalMs, 0), 0);
  await h.advance(15 * S).blur();
  assert.equal((await h.stats.getDay(h.now)).totalMs, 15 * S);
});

test('delete does not affect the outbox (events already queued/sent are unchanged) and rejects bad requests', async () => {
  const h = await new Harness({ browser: simple() }).boot();
  await h.focus(1); await h.advance(5 * S).blur();
  const pending = h.outbox.pending;
  await h.tracker.deleteStats({ scope: 'all' });
  assert.equal(h.outbox.pending, pending);
  await assert.rejects(h.tracker.deleteStats({ scope: 'bogus' }), /Invalid/);
  await assert.rejects(h.tracker.deleteStats({ scope: 'site' }), /Invalid/);
});
