import test from 'node:test';
import assert from 'node:assert/strict';
import { categorize, defaultCategory, categoryTotals, focusScore, focusLabel, CATEGORIES } from '../src/core/categories.js';
import { normalizeGoals, evaluateGoals, worstLimitState, pendingAlerts } from '../src/core/goals.js';
import { normalizeSettings } from '../src/core/settings.js';
import { categorySplit, dailyStacks } from '../src/ui/dashboard-model.js';
import { Harness, FakeBrowser, MemoryStorage } from './helpers/fakes.js';
import { fmtDuration } from '../src/ui/format.js';

const S = 1000, MIN = 60 * S;
const day = domains => ({ domains, totalMs: Object.values(domains).reduce((a, b) => a + b, 0), hours: [], estimatedMs: 0, date: '2026-12-12' });

// ---------- categories ----------
test('built-in categories: exact, subdomain inheritance, most specific wins, unknown -> Other', () => {
  assert.equal(categorize('github.com'), 'Work');
  assert.equal(categorize('gist.github.com'), 'Work');
  assert.equal(categorize('music.youtube.com'), 'Entertainment');
  assert.equal(categorize('docs.google.com'), 'Work');
  assert.equal(categorize('google.com'), 'Other');           // only specific Google apps are mapped
  assert.equal(categorize('en.wikipedia.org'), 'Learning');
  assert.equal(categorize('localhost:3000'), 'Work');
  assert.equal(categorize('example.org'), 'Other');
  assert.equal(categorize('notgithub.com'), 'Other');        // not a lookalike match
});

test('user overrides beat defaults, apply to subdomains, and the most specific override wins', () => {
  const o = { 'youtube.com': 'Learning', 'studio.youtube.com': 'Work' };
  assert.equal(categorize('youtube.com', o), 'Learning');
  assert.equal(categorize('www.youtube.com', o), 'Learning');
  assert.equal(categorize('studio.youtube.com', o), 'Work');
  assert.equal(defaultCategory('youtube.com'), 'Entertainment');  // default is untouched
});

test('focus score: weights, empty period, labels', () => {
  const t = { Work: 60 * MIN, Learning: 0, Social: 20 * MIN, Entertainment: 20 * MIN, Other: 0 };
  assert.equal(focusScore(t), 60);
  assert.equal(focusScore({ Work: 0, Learning: 0, Social: 0, Entertainment: 0, Other: 10 * MIN }), 50);
  assert.equal(focusScore({ Work: 1, Learning: 1, Social: 0, Entertainment: 0, Other: 0 }), 100);
  assert.equal(focusScore({ Work: 0, Learning: 0, Social: 5, Entertainment: 5, Other: 0 }), 0);
  assert.equal(focusScore({ Work: 0, Learning: 0, Social: 0, Entertainment: 0, Other: 0 }), null);
  assert.deepEqual([focusLabel(null), focusLabel(80), focusLabel(50), focusLabel(10)], ['No data', 'Focused', 'Mixed', 'Distracted']);
});

test('category totals sum across days with overrides; split shares add up to 1', () => {
  const days = [day({ 'github.com': 30 * MIN, 'youtube.com': 10 * MIN }), day({ 'reddit.com': 20 * MIN })];
  const totals = categoryTotals(days, { 'reddit.com': 'Work' });
  assert.equal(totals.Work, 50 * MIN); assert.equal(totals.Entertainment, 10 * MIN); assert.equal(totals.Social, 0);
  const split = categorySplit(totals);
  assert.deepEqual(split.map(s => s.category), CATEGORIES);
  assert.ok(Math.abs(split.reduce((a, s) => a + s.share, 0) - 1) < 1e-9);
  assert.equal(dailyStacks(days, {})[1].parts.Social, 20 * MIN);
});

// ---------- settings validation ----------
test('settings: overrides and goals are validated, clamped and capped', () => {
  const s = normalizeSettings({
    categoryOverrides: { 'Foo.com': 'Work', 'bar.com': 'NotACategory', '??': 'Work' },
    goals: [
      { id: 'a', type: 'limit', scope: 'site', target: 'YouTube.com', minutes: 45 },
      { id: 'a', type: 'target', scope: 'category', target: 'Work', minutes: 240 },     // duplicate id -> regenerated
      { type: 'limit', scope: 'category', target: 'Nope', minutes: 10 },                 // bad category
      { type: 'limit', scope: 'site', target: 'x.com', minutes: 0 },                     // bad minutes
      { type: 'weird', scope: 'site', target: 'x.com', minutes: 5 },                     // bad type
      'junk', null,
    ],
    goalNotifications: 'yes',
  });
  assert.deepEqual(s.categoryOverrides, { 'foo.com': 'Work' });
  assert.equal(s.goals.length, 2);
  assert.equal(s.goals[0].target, 'youtube.com');
  assert.notEqual(s.goals[0].id, s.goals[1].id);
  assert.equal(s.goalNotifications, false);
  assert.equal(normalizeGoals(Array.from({ length: 40 }, () => ({ type: 'limit', scope: 'site', target: 'a.com', minutes: 5 }))).length, 20);
  assert.deepEqual(normalizeSettings(s), s);                                              // idempotent
});

// ---------- goal evaluation ----------
const L = (target, minutes, scope = 'site') => ({ id: 'l-' + target, type: 'limit', scope, target, minutes });
const T = (target, minutes, scope = 'category') => ({ id: 't-' + target, type: 'target', scope, target, minutes });

test('limit states: ok < 80% <= warning < 100% <= exceeded', () => {
  const g = [L('youtube.com', 50)];
  const st = ms => evaluateGoals(g, day({ 'youtube.com': ms }))[0].state;
  assert.deepEqual([st(10 * MIN), st(39 * MIN), st(40 * MIN), st(49 * MIN), st(50 * MIN), st(90 * MIN)], ['ok', 'ok', 'warning', 'warning', 'exceeded', 'exceeded']);
});

test('site goals include subdomains; category goals use overrides; targets become met', () => {
  const d = day({ 'www.youtube.com': 20 * MIN, 'music.youtube.com': 10 * MIN, 'github.com': 3 * 60 * MIN, 'reddit.com': 5 * MIN });
  const [site, work, social] = evaluateGoals([L('youtube.com', 60), T('Work', 240), L('Social', 30, 'category')], d, {});
  assert.equal(site.usedMs, 30 * MIN);
  assert.equal(work.state, 'progress'); assert.equal(work.usedMs, 180 * MIN);
  assert.equal(social.usedMs, 5 * MIN);
  const moved = evaluateGoals([T('Work', 240)], d, { 'reddit.com': 'Work', 'youtube.com': 'Work' })[0];
  assert.equal(moved.usedMs, 215 * MIN);
  assert.equal(evaluateGoals([T('Work', 150)], d)[0].state, 'met');
});

test('worst limit state ignores targets', () => {
  const items = evaluateGoals([L('a.com', 10), T('Work', 1)], day({ 'a.com': 9 * MIN, 'github.com': 5 * MIN }));
  assert.equal(worstLimitState(items), 'warning');
  assert.equal(worstLimitState([]), 'ok');
});

test('alerts: each threshold fires once; exceeded also silences the warning; targets fire when met', () => {
  const g = [L('a.com', 10), T('Work', 5)];
  let items = evaluateGoals(g, day({ 'a.com': 8 * MIN, 'github.com': MIN }));
  let alerts = pendingAlerts(items, [], fmtDuration);
  assert.deepEqual(alerts.map(a => a.title), ['Approaching your limit']);
  const fired = alerts.flatMap(a => a.keys);
  assert.equal(pendingAlerts(items, fired, fmtDuration).length, 0);
  items = evaluateGoals(g, day({ 'a.com': 12 * MIN, 'github.com': 6 * MIN }));
  alerts = pendingAlerts(items, fired, fmtDuration);
  assert.deepEqual(alerts.map(a => a.title).sort(), ['Goal reached', 'Limit reached']);
  const all = [...fired, ...alerts.flatMap(a => a.keys)];
  assert.equal(pendingAlerts(items, all, fmtDuration).length, 0);
  // jumping straight past 100% never produces a separate, stale warning afterwards
  const jump = evaluateGoals([L('b.com', 10)], day({ 'b.com': 30 * MIN }));
  const a2 = pendingAlerts(jump, [], fmtDuration);
  assert.equal(a2.length, 1); assert.equal(pendingAlerts(jump, a2.flatMap(a => a.keys), fmtDuration).length, 0);
});

// ---------- end to end through the tracker ----------
const tube = () => new FakeBrowser()
  .addWindow(1).addTab(1, 1, 'https://www.youtube.com/watch?v=abc', { active: true }).addTab(1, 2, 'https://github.com/x/y');

const boot = async (settings = {}, browser = tube()) => {
  const h = await new Harness({ browser }).boot();
  await h.setSettings(settings);
  return h;
};

test('badge turns amber at 80% and red at 100% of a limit, and back to teal when the limit goes away', async () => {
  const h = await boot({ goals: [L('youtube.com', 10)] });
  await h.focus(1);
  assert.equal(h.browser.badge.color, '#0d9488');
  await h.run(7 * MIN);
  assert.equal(h.browser.badge.color, '#0d9488');                      // 70%
  await h.run(1 * MIN);
  assert.equal(h.browser.badge.color, '#d97706');                      // 80%
  assert.match(h.browser.badge.title, /nearing limit.*youtube\.com/);
  await h.run(2 * MIN);
  assert.equal(h.browser.badge.color, '#dc2626');                      // 100%
  assert.match(h.browser.badge.title, /limit reached/);
  await h.setSettings({ goals: [] });
  assert.equal(h.browser.badge.color, '#0d9488');
});

test('notifications: one per threshold per goal per day, only when enabled and permitted', async () => {
  const h = await boot({ goals: [L('youtube.com', 10), T('Work', 2)], goalNotifications: true });
  await h.focus(1);
  await h.run(8 * MIN);
  assert.deepEqual(h.browser.notifications.map(n => n.title), ['Approaching your limit']);
  await h.run(30 * S);
  await h.run(30 * S);
  assert.equal(h.browser.notifications.length, 1);                      // no repeat
  await h.run(2 * MIN);
  assert.deepEqual(h.browser.notifications.map(n => n.title), ['Approaching your limit', 'Limit reached']);
  await h.advance(5 * MIN).activate(1, 2);                              // github = Work
  await h.run(3 * MIN);
  assert.equal(h.browser.notifications.at(-1).title, 'Goal reached');
  assert.equal(h.browser.notifications.length, 3);
  await h.restartWorker();                                              // worker restart must not re-fire
  await h.tracker.onHeartbeat();
  assert.equal(h.browser.notifications.length, 3);
});

test('notifications: next day alerts again; disabled or permission revoked stays silent', async () => {
  const h = await boot({ goals: [L('youtube.com', 5)], goalNotifications: true });
  await h.focus(1);
  await h.run(6 * MIN);
  assert.deepEqual(h.browser.notifications.map(n => n.title), ['Approaching your limit', 'Limit reached']); // 80% at 4 min, 100% at 5 min
  h.advance(24 * 3600 * S);
  h.browser.focus(1); await h.restartBrowser(h.browser);                // next day, browser reopened
  await h.setSettings({ goals: [L('youtube.com', 5)], goalNotifications: true });
  await h.focus(1);
  await h.run(6 * MIN);
  assert.equal(h.browser.notifications.length, 4);                       // the same two alerts again, on the new day

  const off = await boot({ goals: [L('youtube.com', 5)], goalNotifications: false });
  await off.focus(1); await off.run(6 * MIN);
  assert.equal(off.browser.notifications.length, 0);
  assert.equal(off.browser.badge.color, '#dc2626');                      // badge still works without notifications

  const denied = await boot({ goals: [L('youtube.com', 5)], goalNotifications: true });
  denied.browser.canNotify = false;
  await denied.focus(1); await denied.run(6 * MIN);
  assert.equal(denied.browser.notifications.length, 0);
});

test('paused tracking raises no alerts; recategorizing a site changes category goals immediately', async () => {
  const h = await boot({ goals: [L('Entertainment', 5, 'category')], goalNotifications: true });
  await h.focus(1);
  await h.advance(4 * MIN);
  await h.setSettings({ paused: true });
  await h.run(10 * MIN);
  assert.equal(h.browser.notifications.length, 0);
  assert.equal(h.browser.badge.text, 'II');
  await h.setSettings({ paused: false });
  await h.run(2 * MIN);
  assert.equal(h.browser.notifications.at(-1).title, 'Limit reached');   // 4 + 2 min > 5
  await h.setSettings({ categoryOverrides: { 'youtube.com': 'Learning' } });
  assert.equal(h.browser.badge.color, '#0d9488');                        // no longer Entertainment
  const state = await h.tracker.getState();
  assert.equal(state.goals[0].usedMs, 0);
});

test('dashboard payload carries goals, overrides and the notification flag; popup state carries goals', async () => {
  const h = await boot({ goals: [T('Work', 1)], categoryOverrides: { 'a.com': 'Social' }, goalNotifications: false });
  await h.focus(1); await h.activate(1, 2); await h.advance(90 * S);
  const d = await h.tracker.getDashboard(7);
  assert.equal(d.goals[0].state, 'met');
  assert.deepEqual(d.categoryOverrides, { 'a.com': 'Social' });
  assert.equal(d.goalNotifications, false);
  assert.equal((await h.tracker.getState()).goals.length, 1);
});

test('deleting data re-evaluates goals (usage drops, badge recovers)', async () => {
  const h = await boot({ goals: [L('youtube.com', 5)] });
  await h.focus(1);
  await h.run(6 * MIN);
  assert.equal(h.browser.badge.color, '#dc2626');
  await h.tracker.deleteStats({ scope: 'all' });
  assert.equal(h.browser.badge.color, '#0d9488');
});
