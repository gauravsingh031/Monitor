// The only place (besides background/index.js) that touches chrome.* directly. Everything else is injected,
// which is what makes the tracker testable with a fake browser.

export function createChromeApi() {
  return {
    async getLastFocusedWindow() {
      try { return await chrome.windows.getLastFocused({ populate: false, windowTypes: ['normal', 'popup'] }); } catch { return null; }
    },
    async getActiveTab(windowId) {
      const [tab] = await chrome.tabs.query({ active: true, windowId });
      return tab ?? null;
    },
    queryIdleState: seconds => chrome.idle.queryState(seconds),
    async setIdleInterval(seconds) { chrome.idle.setDetectionInterval(seconds); },
    // 'notifications' is an OPTIONAL permission, requested only when the user switches goal notifications on.
    async canNotify() {
      try { return !!chrome.notifications && (await chrome.permissions.contains({ permissions: ['notifications'] })); } catch { return false; }
    },
    async notify({ id, title, message }) {
      await chrome.notifications.create(id, { type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title, message });
    },
    async setBadge({ text, color, title }) {
      await chrome.action.setBadgeText({ text });
      await chrome.action.setBadgeBackgroundColor({ color });
      await chrome.action.setTitle({ title });
    },
  };
}

/** Chrome and Edge share the chrome.* API; Edge announces itself with an "Edg" token / "Microsoft Edge" brand. */
export function detectBrowser() {
  const brands = navigator.userAgentData?.brands?.map(b => b.brand) ?? [];
  if (brands.some(b => /edge/i.test(b)) || /\bEdg\//.test(navigator.userAgent)) return 'Edge';
  return 'Chrome';
}
