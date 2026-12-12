import { normalizeDomain } from './domain.js';
import { normalizeOverrides } from './categories.js';
import { normalizeGoals } from './goals.js';

export const MIN_IDLE_SEC = 15; // chrome.idle.setDetectionInterval minimum
export const MAX_IDLE_SEC = 600;

/** Privacy-first defaults: tracking on, domain-only, nothing excluded. */
export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  paused: false,
  trackFullUrl: false,
  excludedDomains: [],
  idleThresholdSec: 60,
  categoryOverrides: {},   // {domain: category} - user re-labelling on top of the built-in map
  goals: [],               // see goals.js
  goalNotifications: false, // needs the optional 'notifications' permission, requested when switched on
});

export function normalizeSettings(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const idle = Number.isFinite(r.idleThresholdSec) ? Math.round(r.idleThresholdSec) : DEFAULT_SETTINGS.idleThresholdSec;
  const excluded = Array.isArray(r.excludedDomains) ? r.excludedDomains : [];
  return {
    enabled: r.enabled === undefined ? DEFAULT_SETTINGS.enabled : r.enabled === true,
    paused: r.paused === true,
    trackFullUrl: r.trackFullUrl === true,
    excludedDomains: [...new Set(excluded.map(normalizeDomain).filter(Boolean))].sort(),
    idleThresholdSec: Math.min(MAX_IDLE_SEC, Math.max(MIN_IDLE_SEC, idle)),
    categoryOverrides: normalizeOverrides(r.categoryOverrides, normalizeDomain),
    goals: normalizeGoals(r.goals),
    goalNotifications: r.goalNotifications === true,
  };
}

export async function loadSettings(storage) {
  const { settings } = await storage.get('settings');
  return normalizeSettings(settings);
}

export async function saveSettings(storage, patch) {
  const next = normalizeSettings({ ...(await loadSettings(storage)), ...patch });
  await storage.set({ settings: next });
  return next;
}

export const isTrackingActive = s => s.enabled && !s.paused;
