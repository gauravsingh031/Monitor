import test from 'node:test';
import assert from 'node:assert/strict';
import { Harness, FakeBrowser, FakeReceiver, simple, T0 } from './helpers/fakes.js';
import { dayKey } from '../src/core/stats.js';

const S = 1000;
const boot = async (opts = {}) => new Harness(opts).boot();
const withBrowser = (b, opts) => boot({ browser: b, ...opts });

// ---------- switching tabs ----------
test('switching between multiple tabs: one TAB_DEACTIVATED/ACTIVATED pair per switch, durations add up to wall time', async () => {
  const h = await withBrowser(simple());
  await h.focus(1);                         // github (tab 11)
  await h.advance(10 * S).activate(1, 12);  // docs.rs
  await h.advance(5 * S).activate(1, 11);   // back to github
  await h.advance(3 * S).blur();
  const ev = await h.delivered();
  assert.deepEqual(ev.map(e => e.eventType), [
    'WINDOW_FOCUSED', 'SESSION_STARTED', 'TAB_ACTIVATED',
    'TAB_DEACTIVATED', 'TAB_ACTIVATED', 'TAB_DEACTIVATED', 'TAB_ACTIVATED',
    'WINDOW_BLURRED', 'TAB_DEACTIVATED', 'SESSION_ENDED']);
  const dur = ev.filter(e => e.eventType === 'TAB_DEACTIVATED').map(e => [e.domain, e.durationMs]);
  assert.deepEqual(dur, [['github.com', 10 * S], ['docs.rs', 5 * S], ['github.com', 3 * S]]);
  assert.equal(ev.find(e => e.eventType === 'SESSION_ENDED').durationMs, 18 * S);
  assert.deepEqual(ev.map(e => e.seq), ev.map((_, i) => i + 1));
});

test('background tabs are never counted and background navigation is ignored', async () => {
  const h = await withBrowser(simple());
  await h.focus(1);
  await h.advance(5 * S);
  const before = h.outbox.pending;
  await h.navigate(12, 'https://spam.example/ads');       // tab 12 is NOT active
  await h.advance(60 * S);
  assert.equal(h.outbox.pending, before);
  await h.blur();
  const [d] = (await h.delivered()).filter(e => e.eventType === 'TAB_DEACTIVATED');
  assert.equal(d.domain, 'github.com');
  assert.equal(d.durationMs, 65 * S);
});

// ---------- switching windows ----------
test('switching between browser windows moves tracking to the other window exactly once', async () => {
  const h = await withBrowser(simple());
  await h.focus(1);
  await h.advance(10 * S).focus(2);
  await h.advance(20 * S).focus(1);
  const ev = await h.delivered();
  assert.deepEqual(ev.filter(e => /ACTIV|FOCUS/.test(e.eventType)).map(e => `${e.eventType}:${e.windowId}`), [
    'WINDOW_FOCUSED:1', 'TAB_ACTIVATED:1', 'WINDOW_FOCUSED:2', 'TAB_DEACTIVATED:1', 'TAB_ACTIVATED:2', 'WINDOW_FOCUSED:1', 'TAB_DEACTIVATED:2', 'TAB_ACTIVATED:1']);
  assert.equal(ev.filter(e => e.eventType === 'SESSION_STARTED').length, 1); // session continues across windows
  assert.equal(ev.filter(e => e.eventType === 'TAB_DEACTIVATED')[1].durationMs, 20 * S);
});

// ---------- open / close ----------
test('closing the active tab emits TAB_CLOSED, keeps the session and activates the next tab; closing a background tab emits nothing', async () => {
  const h = await withBrowser(simple());
  await h.focus(1);
  await h.advance(4 * S);
  let pending = h.outbox.pending;
  await h.close(99);                                       // unknown tab
  const b = h.browser.addTab(1, 13, 'https://example.org/'); // background tab opened
  await h.close(13);
  assert.equal(h.outbox.pending, pending);
  await h.advance(2 * S).close(11);                        // the active one
  const ev = await h.delivered();
  const tail = ev.slice(3).map(e => e.eventType);
  assert.deepEqual(tail, ['TAB_CLOSED', 'TAB_DEACTIVATED', 'TAB_ACTIVATED']);
  assert.equal(ev.find(e => e.eventType === 'TAB_DEACTIVATED').durationMs, 6 * S);
  assert.equal(ev.at(-1).domain, 'docs.rs');
  assert.ok(!ev.some(e => e.eventType === 'SESSION_ENDED'));
});

test('closing the last tab of the focused window ends the session', async () => {
  const b = new FakeBrowser().addWindow(1).addTab(1, 1, 'https://a.com/', { active: true });
  const h = await withBrowser(b);
  await h.focus(1);
  await h.advance(3 * S);
  b.windows.delete(1);                 // window gone: the browser reports focus lost
  await h.close(1);
  await h.blur();
  const types = await h.types();
  assert.ok(types.includes('TAB_CLOSED'));
  assert.equal(types.at(-1), 'SESSION_ENDED');
});

// ---------- navigation ----------
test('navigating within a tab: domain change -> URL_CHANGED; query/hash/same-domain changes in domain-only mode -> nothing', async () => {
  const h = await withBrowser(simple());
  await h.focus(1);
  await h.advance(5 * S);
  const n = h.outbox.pending;
  await h.navigate(11, 'https://github.com/other/repo?x=1#y');
  await h.navigate(11, 'https://github.com/a/b?tab=code');
  assert.equal(h.outbox.pending, n);                       // same domain, domain-only
  await h.advance(7 * S).navigate(11, 'https://stackoverflow.com/q/1');
  const url = (await h.delivered()).find(e => e.eventType === 'URL_CHANGED');
  assert.equal(url.domain, 'stackoverflow.com');
  assert.equal(url.previousDomain, 'github.com');
  assert.equal(url.durationMs, 12 * S);
  assert.equal(url.url, null);
});

test('full-URL mode records cleaned paths and path changes produce URL_CHANGED', async () => {
  const h = await withBrowser(simple());
  await h.setSettings({ trackFullUrl: true });
  await h.focus(1);
  await h.advance(2 * S).navigate(11, 'https://github.com/x/y?token=SECRET#frag');
  const ev = await h.delivered();
  assert.equal(ev.find(e => e.eventType === 'TAB_ACTIVATED').url, 'https://github.com/a/b');
  assert.equal(ev.find(e => e.eventType === 'URL_CHANGED').url, 'https://github.com/x/y');
  assert.ok(!JSON.stringify(ev).includes('SECRET'));
});

// ---------- focus loss ----------
test('browser losing focus (alt-tab) stops the clock; regaining focus starts a new segment', async () => {
  const h = await withBrowser(simple());
  await h.focus(1);
  await h.advance(10 * S).blur();
  await h.advance(600 * S).focus(1);        // ten minutes in another app
  await h.advance(5 * S).blur();
  const d = (await h.delivered()).filter(e => e.eventType === 'TAB_DEACTIVATED').map(e => e.durationMs);
  assert.deepEqual(d, [10 * S, 5 * S]);
  assert.equal((await h.stats.getDay(h.now)).totalMs, 15 * S);
});

test('minimized window is not tracked', async () => {
  const h = await withBrowser(simple());
  await h.focus(1);
  await h.advance(4 * S);
  h.browser.windows.get(1).state = 'minimized';
  await h.tracker.onWindowFocusChanged(1);
  assert.ok((await h.types()).includes('SESSION_ENDED'));
});

// ---------- idle ----------
test('system idle: time before the idle threshold counts, the idle wait does not (estimated), resume restarts tracking', async () => {
  const h = await withBrowser(simple());                   // idle threshold 60 s
  await h.focus(1);
  await h.advance(300 * S).idle('idle');                   // Chrome fires 'idle' 60 s after last input
  await h.advance(1200 * S).idle('active');
  await h.advance(10 * S).blur();
  const ev = await h.delivered();
  const first = ev.find(e => e.eventType === 'TAB_DEACTIVATED');
  assert.equal(first.durationMs, 240 * S);                 // 300 - 60 back-dated
  assert.equal(first.dataQuality, 'ESTIMATED');
  assert.ok(ev.some(e => e.eventType === 'IDLE_STARTED' && e.dataQuality === 'ESTIMATED'));
  assert.ok(ev.some(e => e.eventType === 'IDLE_ENDED'));
  const reactivated = ev.filter(e => e.eventType === 'TAB_ACTIVATED');
  assert.equal(reactivated.length, 2);
  assert.equal(Date.parse(reactivated[1].timestamp), T0 + 1500 * S);
  assert.equal((await h.stats.getDay(h.now)).totalMs, 250 * S);
});

test('idle but the focused tab is playing audio (video/music): time keeps counting; silent idle still does not', async () => {
  const h = await withBrowser(simple());
  h.browser.windows.get(1).tabs.find(t => t.id === 11).audible = true;
  await h.focus(1);
  await h.run(60 * S);
  await h.idle('idle');                                    // no keyboard/mouse for 60 s, but a video is playing
  await h.run(840 * S);                                    // heartbeats keep the segment alive
  const seg = h.tracker.engine.segment;
  const [today] = await h.stats.getRange(h.now, 1, { domain: seg.domain, startedAt: seg.startedAt, endedAt: h.now });
  assert.equal(today.totalMs, 900 * S);
  h.browser.windows.get(1).tabs.find(t => t.id === 11).audible = false; // video ends
  await h.run(60 * S);
  assert.equal(h.tracker.engine.segment, null);            // silent + idle: no longer counted
  const total = (await h.stats.getDay(h.now)).totalMs;
  assert.ok(total >= 900 * S && total <= 960 * S, `total ${total}`);
});

test('idle in a fullscreen window (muted video): keeps counting', async () => {
  const h = await withBrowser(simple());
  h.browser.windows.get(1).state = 'fullscreen';
  await h.focus(1);
  await h.run(60 * S);
  await h.idle('idle');
  await h.run(300 * S);
  assert.ok(h.tracker.engine.segment, 'segment still open');
  h.browser.windows.get(1).state = 'normal';
  await h.run(60 * S);
  assert.equal(h.tracker.engine.segment, null);
});

test('screen lock is exact (not back-dated) and observed', async () => {
  const h = await withBrowser(simple());
  await h.focus(1);
  await h.advance(30 * S).idle('locked');
  await h.advance(3600 * S).idle('active');
  const d = (await h.delivered()).find(e => e.eventType === 'TAB_DEACTIVATED');
  assert.equal(d.durationMs, 30 * S);
  assert.equal(d.dataQuality, 'OBSERVED');
});

// ---------- sleep / worker / browser restart ----------
test('system sleep: heartbeat after a long gap closes at the last time we saw the user, never counts the sleep', async () => {
  const h = await withBrowser(simple());
  await h.focus(1);
  await h.advance(30 * S).tracker.onHeartbeat();
  await h.advance(8 * 3600 * S).tracker.onHeartbeat();     // laptop slept, resumed 8 h later, still on the same tab
  const ev = await h.delivered();
  const d = ev.find(e => e.eventType === 'TAB_DEACTIVATED');
  assert.equal(d.durationMs, 30 * S);
  assert.equal(d.dataQuality, 'ESTIMATED');
  assert.equal(d.reason, 'time_gap');
  assert.equal(ev.at(-1).eventType, 'TAB_ACTIVATED');
  assert.equal((await h.stats.getDay(h.now)).totalMs, 30 * S);
});

test('service-worker restart: tracking continues seamlessly, seq numbers never repeat, nothing double counted', async () => {
  const h = await withBrowser(simple());
  await h.focus(1);
  await h.advance(20 * S);
  const seqBefore = h.outbox.meta.nextSeq;
  await h.restartWorker();                                 // worker killed by Chrome and revived by an event
  await h.advance(10 * S).activate(1, 12);
  const ev = await h.delivered();
  assert.equal(ev.filter(e => e.eventType === 'SESSION_STARTED').length, 1);
  assert.equal(ev.find(e => e.eventType === 'TAB_DEACTIVATED').durationMs, 30 * S);
  assert.ok(ev.every((e, i) => e.seq === i + 1));
  assert.ok(h.outbox.meta.nextSeq > seqBefore);
});

test('browser restart / crash: the old segment is closed at lastSeenAt (estimated), tab-id reuse cannot fake continuity', async () => {
  const h = await withBrowser(simple());
  await h.focus(1);
  await h.advance(30 * S).tracker.onHeartbeat();
  await h.advance(20 * S);                                  // crash happens here; last heartbeat was 20 s ago
  h.advance(5 * 60 * S);                                    // browser comes back 5 minutes later
  const b2 = new FakeBrowser().addWindow(1).addTab(1, 11, 'https://github.com/a/b', { active: true }); // same ids, same URL
  b2.focus(1);
  await h.restartBrowser(b2);
  const ev = await h.delivered();
  const d = ev.find(e => e.eventType === 'TAB_DEACTIVATED');
  assert.equal(d.durationMs, 30 * S);
  assert.equal(d.reason, 'browser_restart');
  assert.equal(d.dataQuality, 'ESTIMATED');
  assert.ok(ev.some(e => e.eventType === 'SESSION_ENDED' && e.dataQuality === 'ESTIMATED'));
  const [a1, a2] = ev.filter(e => e.eventType === 'TAB_ACTIVATED');
  assert.equal(Date.parse(a2.timestamp) - Date.parse(a1.timestamp), 350 * S);
});

test('extension reload while idle: IDLE_ENDED is still emitted after the worker lost its memory', async () => {
  const h = await withBrowser(simple());
  await h.focus(1);
  await h.advance(100 * S).idle('idle');
  await h.restartWorker();
  await h.advance(300 * S).idle('active');
  const types = await h.types();
  assert.equal(types.filter(t => t === 'IDLE_STARTED').length, 1);
  assert.equal(types.filter(t => t === 'IDLE_ENDED').length, 1);
});

// ---------- local app disconnection ----------
test('local app unavailable: tracking is unaffected, events buffer, then arrive in order exactly once', async () => {
  const receiver = new FakeReceiver(); receiver.online = false;
  const h = await withBrowser(simple(), { receiver });
  await h.focus(1);
  await h.advance(5 * S).activate(1, 12);
  await h.advance(5 * S).blur();
  await h.dispatcher.flush({ force: true });
  assert.equal(h.dispatcher.status.state, 'unavailable');
  assert.equal(receiver.events('inst-1').length, 0);
  assert.ok(h.outbox.pending >= 8);
  await h.restartWorker();                                 // worker dies while offline: buffer must persist
  receiver.online = true;
  const ev = await h.delivered();
  assert.deepEqual(ev.map(e => e.seq), ev.map((_, i) => i + 1));
  assert.equal(new Set(ev.map(e => e.eventId)).size, ev.length);
  assert.equal(h.outbox.pending, 0);
  assert.equal(receiver.duplicatesSeen, 0);
});

test('bounded buffer while offline never blocks tracking and reports the gap on reconnect', async () => {
  const receiver = new FakeReceiver(); receiver.online = false;
  const h = await withBrowser(simple(), { receiver, maxEvents: 6 });
  await h.focus(1);
  for (let i = 0; i < 20; i++) { await h.advance(S).activate(1, i % 2 ? 11 : 12); }
  assert.equal(h.outbox.pending, 6);
  receiver.online = true;
  await h.delivered();
  assert.equal(receiver.gaps.length, 1);
  assert.equal(receiver.events('inst-1').length, 6);
});

// ---------- accuracy ----------
test('accurate time calculation: stats equal the sum of foreground intervals, split at local midnight', async () => {
  const start = new Date(2026, 11, 12, 23, 59, 30).getTime();         // 30 s before local midnight
  const h = await boot({ browser: simple(), now: start });
  await h.focus(1);
  await h.advance(90 * S).activate(1, 12);                             // 90 s on github, crossing midnight
  await h.advance(10 * S).blur();
  const d1 = await h.stats.getDay(start);
  const d2 = await h.stats.getDay(start + 3600 * S);
  assert.equal(d1.totalMs, 30 * S);
  assert.equal(d2.totalMs, 70 * S);
  assert.equal(d2.domains['github.com'], 60 * S);
  assert.equal(dayKey(start + 3600 * S) > dayKey(start), true);
});

test('getState exposes live numbers for the popup', async () => {
  const h = await withBrowser(simple());
  await h.focus(1);
  await h.advance(42 * S);
  const s = await h.tracker.getState();
  assert.equal(s.status, 'tracking');
  assert.equal(s.current.domain, 'github.com');
  assert.equal(s.now - s.current.startedAt, 42 * S);
  assert.equal(s.todayMs, 42 * S);
  assert.equal(h.browser.badge.text, 'ON');
});

// ---------- multiple browser instances ----------
test('multiple browser instances (Chrome + Edge): independent sequences, one receiver, no interference', async () => {
  const receiver = new FakeReceiver();
  const chrome = await boot({ receiver, instanceId: 'chrome-1', browserName: 'Chrome', browser: simple() });
  const edge = await boot({ receiver, instanceId: 'edge-1', browserName: 'Edge', browser: simple() });
  await chrome.focus(1);
  await chrome.advance(10 * S).blur();
  edge.now = chrome.now; await edge.focus(2);
  await edge.advance(7 * S).blur();
  const c = await chrome.delivered(), e = await edge.delivered();
  assert.ok(c.every(x => x.browser === 'Chrome' && x.instanceId === 'chrome-1'));
  assert.ok(e.every(x => x.browser === 'Edge' && x.instanceId === 'edge-1'));
  assert.deepEqual(c.map(x => x.seq), c.map((_, i) => i + 1));
  assert.deepEqual(e.map(x => x.seq), e.map((_, i) => i + 1));
  assert.equal(new Set([...c, ...e].map(x => x.eventId)).size, c.length + e.length);
  assert.equal(c.find(x => x.eventType === 'TAB_DEACTIVATED').durationMs, 10 * S);
  assert.equal(e.find(x => x.eventType === 'TAB_DEACTIVATED').durationMs, 7 * S);
});

// ---------- privacy controls ----------
test('pause/resume: nothing is recorded while paused; resume starts a fresh segment', async () => {
  const h = await withBrowser(simple());
  await h.focus(1);
  await h.advance(10 * S).setSettings({ paused: true });
  assert.equal((await h.tracker.getState()).status, 'paused');
  const n = h.outbox.pending;
  await h.advance(30 * S).activate(1, 12);
  await h.advance(30 * S).navigate(12, 'https://secret.example/');
  await h.blur(); await h.focus(1);
  assert.equal(h.outbox.pending, n);                       // total silence while paused
  await h.advance(5 * S).setSettings({ paused: false });
  await h.advance(10 * S).blur();
  const d = (await h.delivered()).filter(e => e.eventType === 'TAB_DEACTIVATED');
  assert.deepEqual(d.map(e => [e.domain, e.durationMs]), [['github.com', 10 * S], ['secret.example', 10 * S]]); // the active tab after resume
  assert.equal(h.browser.badge.text, 'ON');
});

test('disabled tracking records nothing and shows OFF', async () => {
  const h = await withBrowser(simple());
  await h.setSettings({ enabled: false });
  await h.focus(1); await h.advance(5 * S).activate(1, 12);
  assert.equal(h.outbox.pending, 0);
  assert.equal(h.browser.badge.text, 'OFF');
});

test('excluded domains: never recorded, and moving onto one ends the session', async () => {
  const h = await withBrowser(simple());
  await h.setSettings({ excludedDomains: ['bank.com', 'docs.rs'] });
  await h.focus(1);
  await h.advance(5 * S).activate(1, 12);                  // docs.rs is excluded
  await h.advance(60 * S).navigate(12, 'https://login.bank.com/');
  await h.advance(5 * S).navigate(12, 'https://example.org/');
  const ev = await h.delivered();
  assert.ok(!JSON.stringify(ev).match(/docs\.rs|bank\.com/));
  assert.deepEqual(ev.filter(e => /SESSION/.test(e.eventType)).map(e => e.eventType), ['SESSION_STARTED', 'SESSION_ENDED', 'SESSION_STARTED']);
  assert.equal((await h.stats.getDay(h.now)).totalMs, 5 * S);
});

test('incognito tabs and restricted pages are never recorded', async () => {
  const b = new FakeBrowser().addWindow(1).addTab(1, 1, 'chrome://settings', { active: true })
    .addWindow(2, { incognito: true }).addTab(2, 2, 'https://private.example/', { active: true });
  const h = await withBrowser(b);
  await h.focus(1);
  await h.advance(5 * S).focus(2);
  b.windows.get(1).tabs[0].url = 'edge://extensions'; await h.focus(1);
  b.addWindow(3).addTab(3, 3, 'https://normal.example/', { active: true });
  b.windows.get(3).tabs[0].incognito = true;               // tab-level flag as well
  await h.focus(3);
  assert.equal(h.outbox.pending, 0);
});

test('events contain only whitelisted fields: no title, cookies, form data or page content', async () => {
  const h = await withBrowser(simple());
  h.browser.tab(11).title = 'My secret inbox'; h.browser.tab(11).favIconUrl = 'x';
  await h.focus(1); await h.advance(S).blur();
  const allowed = new Set(['schemaVersion', 'eventId', 'instanceId', 'seq', 'eventType', 'browser', 'domain', 'url', 'timestamp', 'tabId', 'windowId',
    'sessionId', 'durationMs', 'previousDomain', 'previousUrl', 'reason', 'dataQuality', 'incognito']);
  for (const e of await h.delivered()) assert.ok(Object.keys(e).every(k => allowed.has(k)), Object.keys(e).join());
  assert.ok(!JSON.stringify(await h.delivered()).includes('secret inbox'));
});

test('a failing step never wedges the serialized queue', async () => {
  const h = await withBrowser(simple());
  h.tracker.log = () => {};
  const orig = h.browser.api.getLastFocusedWindow;
  h.browser.api.getLastFocusedWindow = async () => { throw new Error('boom'); };
  await assert.rejects(h.tracker.onTabActivated(), /boom/);
  h.browser.api.getLastFocusedWindow = orig;
  await h.focus(1);
  assert.ok((await h.types()).includes('TAB_ACTIVATED'));
});
