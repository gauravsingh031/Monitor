import { Outbox } from '../../src/core/outbox.js';
import { Dispatcher } from '../../src/core/dispatcher.js';
import { StatsStore } from '../../src/core/stats.js';
import { Tracker } from '../../src/core/tracker.js';
import { saveSettings } from '../../src/core/settings.js';
import { TransportError } from '../../src/transport/transport.js';

/** chrome.storage-compatible in-memory area. */
export class MemoryStorage {
  data = new Map();
  async get(keys) {
    if (keys === null || keys === undefined) return Object.fromEntries(this.data);
    const list = Array.isArray(keys) ? keys : [keys];
    const out = {};
    for (const k of list) if (this.data.has(k)) out[k] = structuredClone(this.data.get(k));
    return out;
  }
  async set(obj) { for (const [k, v] of Object.entries(obj)) this.data.set(k, structuredClone(v)); }
  async remove(keys) { for (const k of [].concat(keys)) this.data.delete(k); }
}

export const NONE = -1;

/** Minimal model of windows/tabs/idle exposing the same surface as createChromeApi(). */
export class FakeBrowser {
  windows = new Map();
  focusedId = NONE;
  lastFocusedId = null;
  idle = 'active';
  badge = null;
  notifications = [];
  canNotify = true;

  addWindow(id, { incognito = false, state = 'normal' } = {}) { this.windows.set(id, { id, incognito, state, tabs: [] }); return this; }
  addTab(windowId, id, url, { active = false, audible = false } = {}) {
    const w = this.windows.get(windowId);
    if (active) w.tabs.forEach(t => (t.active = false));
    w.tabs.push({ id, url, active, audible, incognito: w.incognito, windowId });
    return this;
  }
  focus(id) { this.focusedId = id; this.lastFocusedId = id; }
  blur() { this.focusedId = NONE; }
  activate(windowId, tabId) { this.windows.get(windowId).tabs.forEach(t => (t.active = t.id === tabId)); }
  tab(id) { for (const w of this.windows.values()) { const t = w.tabs.find(t => t.id === id); if (t) return t; } return null; }
  navigate(tabId, url) { this.tab(tabId).url = url; }
  closeTab(tabId) {
    for (const w of this.windows.values()) {
      const i = w.tabs.findIndex(t => t.id === tabId);
      if (i < 0) continue;
      const [gone] = w.tabs.splice(i, 1);
      if (gone.active && w.tabs.length) w.tabs.at(-1).active = true;
    }
  }

  api = {
    getLastFocusedWindow: async () => {
      const w = this.windows.get(this.lastFocusedId);
      return w ? { id: w.id, focused: this.focusedId === w.id, state: w.state, incognito: w.incognito } : null;
    },
    getActiveTab: async windowId => this.windows.get(windowId)?.tabs.find(t => t.active) ?? null,
    queryIdleState: async () => this.idle,
    setIdleInterval: async () => {},
    setBadge: async b => { this.badge = b; },
    canNotify: async () => this.canNotify,
    notify: async n => { this.notifications.push(n); },
  };
}

/** Behaves like the C# receiver: de-duplicates on (instanceId, seq), stores only the contiguous prefix, records gaps. */
export class FakeReceiver {
  online = true;
  loseNextAck = false;
  stores = new Map();
  gaps = [];
  duplicatesSeen = 0;

  store(id) { if (!this.stores.has(id)) this.stores.set(id, { last: 0, events: [] }); return this.stores.get(id); }
  events(id) { return this.store(id).events; }

  transport(instanceId) {
    const self = this;
    return {
      async open() {
        if (!self.online) throw new TransportError('APP_UNAVAILABLE', 'Native host not reachable');
        return { type: 'welcome', lastSeq: self.store(instanceId).last };
      },
      async send({ instanceId: id, baseSeq, events }) {
        if (!self.online) throw new TransportError('APP_UNAVAILABLE', 'Native host not reachable');
        const s = self.store(id);
        if (baseSeq > s.last + 1) { self.gaps.push([s.last + 1, baseSeq - 1]); s.last = baseSeq - 1; }
        for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
          if (e.seq <= s.last) { self.duplicatesSeen++; continue; }
          if (e.seq !== s.last + 1) break;
          s.events.push(e); s.last = e.seq;
        }
        if (self.loseNextAck) { self.loseNextAck = false; throw new TransportError('TIMEOUT', 'ack lost'); }
        return { type: 'ack', ackedSeq: s.last };
      },
      close() {},
    };
  }
}

export const T0 = Date.UTC(2026, 11, 12, 10, 0, 0);

/** One simulated browser profile: fake browser + extension (tracker/outbox/dispatcher) with a manual clock. */
export class Harness {
  constructor({ receiver = new FakeReceiver(), instanceId = 'inst-1', browserName = 'Chrome', maxEvents = 5000, now = T0,
    storage = new MemoryStorage(), sessionStorage = new MemoryStorage(), browser = new FakeBrowser() } = {}) {
    Object.assign(this, { receiver, instanceId, browserName, maxEvents, storage, sessionStorage, browser, now });
    this.idCounter = 0;
  }

  clock = () => this.now;
  advance(ms) { this.now += ms; return this; }
  /** Lets time pass the way a live browser does: a heartbeat alarm every 30 s. */
  async run(ms) {
    for (let left = ms; left > 0;) { const step = Math.min(30_000, left); this.now += step; left -= step; await this.tracker.onHeartbeat(); }
  }

  async boot() {
    this.outbox = new Outbox(this.storage, { maxEvents: this.maxEvents });
    await this.outbox.init();
    this.dispatcher = new Dispatcher({
      outbox: this.outbox, transport: this.receiver.transport(this.instanceId), instanceId: this.instanceId,
      clock: this.clock, setTimer: () => 0, clearTimer: () => {},
    });
    this.stats = new StatsStore(this.storage);
    this.tracker = new Tracker({
      api: this.browser.api, storage: this.storage, sessionStorage: this.sessionStorage, outbox: this.outbox, dispatcher: this.dispatcher,
      stats: this.stats, browser: this.browserName, instanceId: this.instanceId, clock: this.clock,
      newId: () => `${this.instanceId}-id-${++this.idCounter}`, log: (l, e) => { throw e; },
    });
    await this.tracker.init();
    return this;
  }

  /** Service worker killed and restarted (storage.local and storage.session survive). */
  restartWorker() { return this.boot(); }
  /** Browser fully restarted: storage.session is wiped, tab ids start over. */
  restartBrowser(browser = new FakeBrowser()) { this.sessionStorage = new MemoryStorage(); this.browser = browser; return this.boot(); }

  async setSettings(patch) { await saveSettings(this.storage, patch); await this.tracker.onSettingsChanged(); }

  // convenience user actions (browser state change + the notification Chrome would fire)
  async focus(id) { this.browser.focus(id); await this.tracker.onWindowFocusChanged(id); }
  async blur() { this.browser.blur(); await this.tracker.onWindowFocusChanged(NONE); }
  async activate(win, tab) { this.browser.activate(win, tab); await this.tracker.onTabActivated({ tabId: tab, windowId: win }); }
  async navigate(tab, url) {
    this.browser.navigate(tab, url);
    await this.tracker.onTabUpdated(tab, { url }, this.browser.tab(tab));
  }
  async close(tab) { this.browser.closeTab(tab); await this.tracker.onTabRemoved(tab); }
  async idle(state) { this.browser.idle = state; await this.tracker.onIdleStateChanged(state); }

  /** Everything the Windows app has received for this instance, after flushing the outbox. */
  async delivered() { await this.dispatcher.flush({ force: true }); return this.receiver.events(this.instanceId); }
  async types() { return (await this.delivered()).map(e => e.eventType); }
}

export const simple = () => new FakeBrowser()
  .addWindow(1).addTab(1, 11, 'https://github.com/a/b?tab=readme#top', { active: true }).addTab(1, 12, 'https://docs.rs/serde/latest')
  .addWindow(2).addTab(2, 21, 'https://news.ycombinator.com/item?id=1', { active: true });
