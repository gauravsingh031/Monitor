// Daily goals: limits ("at most N minutes") and targets ("at least N minutes"), on a site or a whole category. Pure.

import { normalizeDomain, domainMatches } from './domain.js';
import { CATEGORIES, categorize } from './categories.js';

export const GOAL_TYPES = Object.freeze(['limit', 'target']);
export const GOAL_SCOPES = Object.freeze(['site', 'category']);
export const MAX_GOALS = 20;
export const WARN_RATIO = 0.8;

export function normalizeGoals(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const g of raw) {
    if (out.length >= MAX_GOALS) break;
    if (!g || typeof g !== 'object' || !GOAL_TYPES.includes(g.type) || !GOAL_SCOPES.includes(g.scope)) continue;
    const target = g.scope === 'site' ? normalizeDomain(g.target) : CATEGORIES.includes(g.target) ? g.target : null;
    const minutes = Math.round(Number(g.minutes));
    if (!target || !(minutes >= 1 && minutes <= 1440)) continue;
    let id = typeof g.id === 'string' && /^[\w-]{1,40}$/.test(g.id) ? g.id : '';
    if (!id || seen.has(id)) id = 'g' + crypto.randomUUID().slice(0, 8);
    seen.add(id);
    out.push({ id, type: g.type, scope: g.scope, target, minutes });
  }
  return out;
}

export const goalLabel = g => (g.scope === 'site' ? g.target : `${g.target} sites`);

/**
 * @param goals normalized goals
 * @param day   {domains: {domain: ms}} for TODAY (including the still-open visit)
 * @returns each goal with usedMs, limitMs, ratio and state: limit -> ok|warning|exceeded, target -> progress|met
 */
export function evaluateGoals(goals, day, overrides = {}) {
  const entries = Object.entries(day?.domains ?? {});
  return goals.map(g => {
    let usedMs = 0;
    for (const [domain, ms] of entries) {
      if (g.scope === 'site' ? domainMatches(domain, g.target) : categorize(domain, overrides) === g.target) usedMs += ms;
    }
    const limitMs = g.minutes * 60_000;
    const ratio = usedMs / limitMs;
    const state = g.type === 'limit' ? (ratio >= 1 ? 'exceeded' : ratio >= WARN_RATIO ? 'warning' : 'ok') : (ratio >= 1 ? 'met' : 'progress');
    return { ...g, label: goalLabel(g), usedMs, limitMs, ratio, state };
  });
}

/** Most severe limit state across goals, for the toolbar badge. */
export function worstLimitState(items) {
  if (items.some(i => i.type === 'limit' && i.state === 'exceeded')) return 'exceeded';
  if (items.some(i => i.type === 'limit' && i.state === 'warning')) return 'warning';
  return 'ok';
}

/** Alerts that should be raised now, given which ones already fired today. Returns [{key, title, message}] */
export function pendingAlerts(items, firedKeys, fmt) {
  const fired = new Set(firedKeys);
  const alerts = [];
  for (const i of items) {
    const used = fmt(i.usedMs), lim = fmt(i.limitMs);
    if (i.type === 'limit' && i.state === 'exceeded' && !fired.has(`${i.id}:exceeded`)) {
      alerts.push({ keys: [`${i.id}:warning`, `${i.id}:exceeded`], title: 'Limit reached', message: `${i.label}: ${used} today – your limit is ${lim}.` });
    } else if (i.type === 'limit' && i.state === 'warning' && !fired.has(`${i.id}:warning`)) {
      alerts.push({ keys: [`${i.id}:warning`], title: 'Approaching your limit', message: `${i.label}: ${used} of ${lim} used today.` });
    } else if (i.type === 'target' && i.state === 'met' && !fired.has(`${i.id}:met`)) {
      alerts.push({ keys: [`${i.id}:met`], title: 'Goal reached', message: `${i.label}: ${used} today – target of ${lim} met.` });
    }
  }
  return alerts;
}
