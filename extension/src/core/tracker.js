// Orchestrator: turns browser notifications into engine transitions, events (-> outbox) and stats.
//
// Design rules
//  * Every notification only means "something may have changed". We then ask the browser for the ground truth
//    (focused window + its active tab + idle state) instead of trusting event payloads or ordering.
//  * All work is serialized on one promise chain, so seq numbers and engine state never interleave even though
//    chrome fires events concurrently and the service worker can be killed at any await.
//  * State needed after a service-worker restart is persisted after every transition (tiny: one key).

import { SessionEngine, EventType, Quality } from './session-engine.js';
import { sanitizeUrl, isExcluded } from './domain.js';
import { loadSettings, isTrackingActive } from './settings.js';
import { startOfLocalDay, datesForRange, dayKey } from './stats.js';
import { evaluateGoals, worstLimitState, pendingAlerts } from './goals.js';
import { fmtDuration } from '../ui/format.js';

const STATE_KEY = 'tracker:state';
const ALERTS_KEY = 'goalAlerts';
const WINDOW_ID_NONE = -1;

const DEFAULT_META = () => ({ idleState: 'active', idleReported: false, windowFocused: false, lastWindowId: null });

export class Tracker {
  #queue = Promise.resolve();
  #lastBadge = '';

  /**
   * @param {object} d
   * @param d.api       {getLastFocusedWindow, getActiveTab, queryIdleState, setIdleInterval, setBadge}
   * @param d.storage   chrome.storage.local-like (persistent)
   * @param d.sessionStorage chrome.storage.session-like (cleared when the browser restarts / extension reloads)
   */
  constructor({ api, storage, sessionStorage, outbox, dispatcher, stats, browser, instanceId, clock = () => Date.now(), newId = () => crypto.randomUUID(), log = () => {} }) {
    Object.assign(this, { api, storage, sessionStorage, outbox, dispatcher, stats, browser, instanceId, clock, newId, log });
    this.engine = new SessionEngine({ newId });
    this.meta = DEFAULT_META();
    this.settings = null;
    this.goalState = { worst: 'ok', items: [] };
  }

  // ---------- lifecycle ----------

  init() {
    return this.#run(async () => {
      this.settings = await loadSettings(this.storage);
      const saved = (await this.storage.get(STATE_KEY))[STATE_KEY];
      this.engine = new SessionEngine({ state: saved?.engine, newId: this.newId });
      this.meta = { ...DEFAULT_META(), ...saved?.meta };

      // storage.session survives service-worker restarts but not a browser restart or extension reload.
      // If the marker is missing, whatever was open before is from a previous run and must be closed (estimated).
      const fresh = !(await this.sessionStorage.get('alive')).alive;
      await this.sessionStorage.set({ alive: true });
      await this.api.setIdleInterval(this.settings.idleThresholdSec);
      if (fresh) this.meta = { ...DEFAULT_META(), idleState: await this.api.queryIdleState(this.settings.idleThresholdSec) };
      await this.#step(t => this.engine.reconcile(t, this.clock(), fresh ? 'startup' : 'worker_restart', { forceClose: fresh }));
      await this.stats.prune(this.clock());
    });
  }

  // ---------- browser notifications ----------

  onTabActivated() { return this.#run(() => this.#apply('tab_switch')); }

  onTabUpdated(tabId, changeInfo, tab) {
    // Only an actual URL change of the visible tab matters. Everything else (title, favicon, loading) is ignored.
    if (changeInfo?.url === undefined || !tab?.active) return Promise.resolve();
    return this.#run(() => this.#apply('navigation'));
  }

  onTabReplaced() { return this.#run(() => this.#apply('navigation')); }

  onTabRemoved(tabId) {
    return this.#run(async () => {
      const result = this.engine.tabClosed(tabId, this.clock());
      if (result.events.length === 0) return; // not the tab we were tracking: report nothing
      await this.#commit(result);
      await this.#apply('tab_closed'); // whichever tab the browser shows next (or none)
    });
  }

  onWindowFocusChanged(windowId) {
    return this.#run(async () => {
      const now = this.clock();
      const focused = windowId !== WINDOW_ID_NONE;
      const target = await this.#computeTarget();
      const drafts = [];
      if (isTrackingActive(this.settings)) {
        if (focused && target && (!this.meta.windowFocused || this.meta.lastWindowId !== windowId)) {
          drafts.push({ eventType: EventType.WINDOW_FOCUSED, at: now, windowId, tabId: target.tabId, reason: 'window_focus' });
        } else if (!focused && this.engine.session && this.meta.windowFocused) {
          drafts.push({ eventType: EventType.WINDOW_BLURRED, at: now, windowId: this.meta.lastWindowId, reason: 'window_blur' });
        }
      }
      this.meta.windowFocused = focused;
      if (focused) this.meta.lastWindowId = windowId;
      await this.#emitAll(drafts);
      await this.#commit(this.engine.apply(target, now, focused ? 'window_focus' : 'window_blur'));
    });
  }

  onIdleStateChanged(state) {
    return this.#run(async () => {
      const now = this.clock();
      this.meta.idleState = state;
      if (!isTrackingActive(this.settings)) return this.#persist();

      if (state === 'active') {
        if (this.meta.idleReported) {
          this.meta.idleReported = false;
          await this.#emitAll([{ eventType: EventType.IDLE_ENDED, at: now, reason: 'idle_ended' }]);
        }
        return this.#apply('idle_ended');
      }
      if (this.engine.hasOpenState && !this.meta.idleReported) {
        if (await this.#computeTarget()) return this.#persist(); // audible tab in the focused window: keep counting
        // chrome.idle reports "idle" only after `threshold` seconds without input, so the user actually stopped then.
        const backdate = state === 'idle' ? this.settings.idleThresholdSec * 1000 : 0;
        const startedAt = this.engine.segment?.startedAt ?? this.engine.session?.startedAt ?? now;
        const endAt = Math.max(now - backdate, startedAt);
        this.meta.idleReported = true;
        await this.#emitAll([{
          eventType: EventType.IDLE_STARTED, at: endAt, reason: state,
          dataQuality: backdate > 0 ? Quality.ESTIMATED : Quality.OBSERVED,
        }]);
        await this.#commit(this.engine.apply(null, now, state, { endAt, estimated: backdate > 0 }));
      } else {
        await this.#persist();
      }
    });
  }

  /** 30-second heartbeat alarm: keeps lastSeenAt fresh, detects sleep/crash gaps and retries delivery. */
  async onHeartbeat() {
    await this.#run(async () => {
      // While 'idle' we also reconcile, so a tab that starts playing audio is picked up and one that stops is closed.
      if (this.engine.hasOpenState || this.meta.idleState === 'idle') await this.#step(t => this.engine.reconcile(t, this.clock(), 'heartbeat'));
      else if (this.settings.goals.length) { await this.#evaluateGoals(); await this.#updateBadge(); }
    });
    await this.dispatcher.flush();
  }

  onSettingsChanged() {
    return this.#run(async () => {
      const prev = this.settings;
      this.settings = await loadSettings(this.storage);
      if (prev.idleThresholdSec !== this.settings.idleThresholdSec) await this.api.setIdleInterval(this.settings.idleThresholdSec);
      const cause = !this.settings.enabled ? 'disabled' : this.settings.paused ? 'paused' : 'settings_changed';
      if (prev.trackFullUrl !== this.settings.trackFullUrl && this.engine.segment) {
        // Same page, different recording granularity: close cleanly instead of faking a navigation.
        await this.#commit(this.engine.apply(null, this.clock(), 'settings_changed'));
      }
      await this.#apply(cause);
    });
  }

  // ---------- queries for the UI (read-only, not queued) ----------

  async getState() {
    const now = this.clock();
    const s = this.settings;
    const seg = this.engine.segment;
    const day = await this.stats.getDay(now);
    const openStart = seg ? await this.stats.clipStart(seg.domain, seg.startedAt) : 0; // respects deletions
    const openMs = seg ? Math.max(0, now - Math.max(openStart, startOfLocalDay(now))) : 0;
    let status = 'waiting';
    if (!s.enabled) status = 'disabled';
    else if (s.paused) status = 'paused';
    else if (seg) status = 'tracking';
    else if (this.meta.idleState !== 'active') status = 'idle';
    return {
      status,
      browser: this.browser,
      current: seg ? { domain: seg.domain, url: seg.url, startedAt: seg.startedAt } : null,
      todayMs: day.totalMs + openMs,
      todayEstimatedMs: day.estimatedMs,
      topDomains: Object.entries(day.domains).sort((a, b) => b[1] - a[1]).slice(0, 5),
      settings: s,
      goals: await this.#computeGoals(),
      connection: this.dispatcher.snapshot(),
      now,
    };
  }

  /** Data for the dashboard page: the last `days` days including the still-open segment. */
  async getDashboard(days = 7) {
    const now = this.clock();
    const n = Math.min(90, Math.max(1, Math.round(Number(days)) || 7));
    const seg = this.engine.segment;
    const live = seg ? { domain: seg.domain, startedAt: seg.startedAt, endedAt: now, estimated: !!seg.estimated } : null;
    const state = await this.getState();
    return {
      days: await this.stats.getRange(now, n, live),
      now, status: state.status, browser: this.browser, connection: state.connection,
      trackFullUrl: this.settings.trackFullUrl,
      categoryOverrides: this.settings.categoryOverrides,
      goals: await this.#computeGoals(),
      goalNotifications: this.settings.goalNotifications,
    };
  }

  /**
   * User-requested deletion of locally stored statistics (serialized with writes so a closing visit cannot resurrect it).
   * scope: 'all' | 'range' (last `days` days) | 'site' (one domain within the last `days` days).
   * Does not touch events already delivered to the Windows app.
   */
  async deleteStats({ scope, days, domain } = {}) {
    const validSite = scope === 'site' && typeof domain === 'string' && domain.length > 0 && domain.length <= 253;
    if (scope !== 'all' && scope !== 'range' && !validSite) throw new Error('Invalid delete request');
    const n = Math.min(90, Math.max(1, Math.round(Number(days)) || 1));
    return this.#run(async () => {
      const now = this.clock();
      if (scope === 'all') await this.stats.deleteAll(now);
      else if (scope === 'range') await this.stats.deleteDays(datesForRange(now, n), now);
      else await this.stats.deleteDomain(domain, datesForRange(now, n), now);
      await this.#evaluateGoals();
      await this.#updateBadge();
    });
  }

  // ---------- internals ----------

  #run(fn) {
    const p = this.#queue.then(fn);
    this.#queue = p.catch(err => this.log('error', err));
    return p;
  }

  async #computeTarget() {
    if (!this.settings || !isTrackingActive(this.settings) || this.meta.idleState === 'locked') return null;
    const win = await this.api.getLastFocusedWindow();
    // Not focused (another app, DevTools, lock screen) or minimized => nothing is being viewed.
    if (!win || !win.focused || win.state === 'minimized' || win.incognito) return null;
    const tab = await this.api.getActiveTab(win.id);
    if (!tab || tab.incognito) return null; // never record private browsing, even if the user enabled the extension there
    // chrome.idle only sees keyboard/mouse input, so someone watching a video or listening to music looks "idle".
    // A visible tab that is playing audio (or a fullscreen window) counts as being used; silent idle time still does not.
    // A fullscreen browser window (YouTube/Netflix theatre mode, even when muted) counts the same way.
    if (this.meta.idleState !== 'active' && !tab.audible && win.state !== 'fullscreen') return null;
    const clean = sanitizeUrl(tab.url || tab.pendingUrl, { fullUrl: this.settings.trackFullUrl });
    if (!clean || isExcluded(clean.domain, this.settings.excludedDomains)) return null; // restricted page / excluded site
    return { tabId: tab.id, windowId: win.id, domain: clean.domain, url: clean.url };
  }

  async #apply(cause, opts) {
    await this.#step(t => this.engine.apply(t, this.clock(), cause, opts));
  }

  async #step(transition) {
    const target = await this.#computeTarget();
    await this.#commit(transition(target));
  }

  async #commit({ events, segments }) {
    await this.#emitAll(events);
    for (const seg of segments) await this.stats.addSegment(seg);
    await this.#persist();
    await this.#evaluateGoals();
    await this.#updateBadge();
  }

  async #emitAll(drafts) {
    for (const d of drafts) {
      await this.outbox.append({
        schemaVersion: 1,
        eventId: this.newId(),
        instanceId: this.instanceId,
        eventType: d.eventType,
        browser: this.browser,
        domain: d.domain ?? null,
        url: d.url ?? null,
        timestamp: new Date(d.at).toISOString(),
        tabId: d.tabId ?? null,
        windowId: d.windowId ?? null,
        sessionId: d.sessionId ?? this.engine.session?.id ?? null,
        durationMs: d.durationMs ?? null,
        previousDomain: d.previousDomain ?? null,
        previousUrl: d.previousUrl ?? null,
        reason: d.reason ?? null,
        dataQuality: d.dataQuality ?? Quality.OBSERVED,
        incognito: false,
      });
    }
    if (drafts.length) this.dispatcher.kick();
  }

  #persist() {
    return this.storage.set({ [STATE_KEY]: { engine: this.engine.snapshot(), meta: this.meta } });
  }

  /** Computes today's progress for every goal, remembers the worst limit state for the badge and raises each alert once. */
  async #evaluateGoals() {
    const items = await this.#computeGoals();
    this.goalState = { worst: worstLimitState(items), items };
    if (items.length && this.settings.goalNotifications && isTrackingActive(this.settings)) await this.#raiseAlerts(items, this.clock());
  }

  /** Pure read: today's progress for every goal, including the visit that is still open. No alerts, no state changes. */
  async #computeGoals() {
    const goals = this.settings?.goals ?? [];
    if (goals.length === 0) return [];
    const now = this.clock();
    const seg = this.engine.segment;
    const live = seg ? { domain: seg.domain, startedAt: seg.startedAt, endedAt: now, estimated: !!seg.estimated } : null;
    const [today] = await this.stats.getRange(now, 1, live);
    return evaluateGoals(goals, today, this.settings.categoryOverrides);
  }

  async #raiseAlerts(items, now) {
    const date = dayKey(now);
    let state = (await this.storage.get(ALERTS_KEY))[ALERTS_KEY];
    if (!state || state.date !== date) state = { date, fired: [] }; // a new day starts with a clean slate
    const alerts = pendingAlerts(items, state.fired, fmtDuration);
    if (alerts.length === 0) return;
    // Mark as fired first: an alert is shown at most once per goal and day, even if showing it fails.
    for (const a of alerts) state.fired.push(...a.keys);
    await this.storage.set({ [ALERTS_KEY]: state });
    if (!(await this.api.canNotify?.())) return; // permission not granted (or revoked): stay silent
    for (const a of alerts) {
      try { await this.api.notify({ id: `pulse-${a.keys.at(-1)}-${date}`, title: a.title, message: a.message }); } catch (e) { this.log('error', e); }
    }
  }

  async #updateBadge() {
    const s = this.settings;
    const worst = this.goalState.worst;
    const hit = this.goalState.items.find(i => i.type === 'limit' && i.state === worst);
    let b;
    if (!s.enabled) b = { text: 'OFF', color: '#6b7280', title: 'Nivora Pulse: tracking is turned off' };
    else if (s.paused) b = { text: 'II', color: '#d97706', title: 'Nivora Pulse: paused' };
    else if (worst === 'exceeded') b = { text: 'ON', color: '#dc2626', title: `Nivora Pulse: limit reached – ${hit.label} (${fmtDuration(hit.usedMs)} of ${fmtDuration(hit.limitMs)})` };
    else if (worst === 'warning') b = { text: 'ON', color: '#d97706', title: `Nivora Pulse: nearing limit – ${hit.label} (${fmtDuration(hit.usedMs)} of ${fmtDuration(hit.limitMs)})` };
    else b = { text: 'ON', color: '#0d9488', title: 'Nivora Pulse: tracking this browser' };
    const key = b.text + b.color + b.title;
    if (key === this.#lastBadge) return;
    this.#lastBadge = key;
    await this.api.setBadge(b);
  }
}
