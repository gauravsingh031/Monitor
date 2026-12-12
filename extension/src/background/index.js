// MV3 service worker entry point. It is deliberately thin: all logic lives in ../core and is unit-tested.
// Listeners MUST be registered synchronously at top level so that Chrome can wake a dormant worker for them.

import { Tracker } from '../core/tracker.js';
import { Outbox } from '../core/outbox.js';
import { Dispatcher } from '../core/dispatcher.js';
import { StatsStore } from '../core/stats.js';
import { saveSettings } from '../core/settings.js';
import { NativeMessagingTransport } from '../transport/transport.js';
import { createChromeApi, detectBrowser } from './chrome-api.js';

const HEARTBEAT = 'heartbeat';
const storage = chrome.storage.local;

async function bootstrap() {
  let { instanceId } = await storage.get('instanceId');
  if (!instanceId) { instanceId = crypto.randomUUID(); await storage.set({ instanceId }); }
  const browser = detectBrowser();
  const extensionVersion = chrome.runtime.getManifest().version;

  const outbox = new Outbox(storage);
  await outbox.init();
  const transport = new NativeMessagingTransport({ hello: () => ({ instanceId, browser, extensionVersion }) });
  const dispatcher = new Dispatcher({ outbox, transport, instanceId });
  const tracker = new Tracker({
    api: createChromeApi(), storage, sessionStorage: chrome.storage.session, outbox, dispatcher,
    stats: new StatsStore(storage), browser, instanceId,
    log: (level, err) => console[level === 'error' ? 'error' : 'log']('[NivoraPulse]', err),
  });
  await tracker.init();
  if (!(await chrome.alarms.get(HEARTBEAT))) chrome.alarms.create(HEARTBEAT, { periodInMinutes: 0.5 });
  return { tracker, dispatcher };
}

const ready = bootstrap();
ready.catch(err => console.error('[NivoraPulse] startup failed', err));
const withTracker = fn => (...args) => { ready.then(ctx => fn(ctx.tracker, ...args)).catch(err => console.error('[NivoraPulse]', err)); };

chrome.tabs.onActivated.addListener(withTracker(t => t.onTabActivated()));
chrome.tabs.onUpdated.addListener(withTracker((t, tabId, changeInfo, tab) => t.onTabUpdated(tabId, changeInfo, tab)));
chrome.tabs.onReplaced.addListener(withTracker(t => t.onTabReplaced()));
chrome.tabs.onRemoved.addListener(withTracker((t, tabId) => t.onTabRemoved(tabId)));
chrome.windows.onFocusChanged.addListener(withTracker((t, windowId) => t.onWindowFocusChanged(windowId)));
chrome.idle.onStateChanged.addListener(withTracker((t, state) => t.onIdleStateChanged(state)));
chrome.alarms.onAlarm.addListener(withTracker((t, alarm) => alarm.name === HEARTBEAT ? t.onHeartbeat() : undefined));

chrome.runtime.onInstalled.addListener(details => {
  if (details.reason === 'install') chrome.runtime.openOptionsPage(); // make the monitoring visible from minute one
});

// Messages from our own popup/options pages only.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  ready.then(async ({ tracker, dispatcher }) => {
    switch (msg?.type) {
      case 'getState':
        return tracker.getState();
      case 'getDashboard':
        return tracker.getDashboard(msg.days);
      case 'deleteStats':
        await tracker.deleteStats(msg);
        return tracker.getDashboard(msg.days);
      case 'updateSettings':
        await saveSettings(storage, msg.patch ?? {});
        await tracker.onSettingsChanged();
        return tracker.getState();
      case 'testConnection':
        await dispatcher.checkConnection();
        await dispatcher.flush({ force: true });
        return tracker.getState();
      default:
        return { error: 'unknown message' };
    }
  }).then(sendResponse, err => sendResponse({ error: String(err?.message ?? err) }));
  return true; // async response
});
