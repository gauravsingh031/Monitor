// Per-day local aggregates used by the popup and the dashboard. Stored in chrome.storage.local,
// never sent anywhere. The Windows app's SQLite database remains the authoritative long-term history.

const KEEP_DAYS = 90;

export const dayKey = ms => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export const startOfLocalDay = ms => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };

const nextLocalHour = ms => { const d = new Date(ms); d.setHours(d.getHours() + 1, 0, 0, 0); return d.getTime(); };

const emptyDay = date => ({ date, totalMs: 0, estimatedMs: 0, estimatedByDomain: {}, domains: {}, hours: new Array(24).fill(0) });

const normalizeDay = (raw, date) => {
  const day = { ...emptyDay(date), ...(raw ?? {}), date };
  if (!Array.isArray(day.hours) || day.hours.length !== 24) day.hours = new Array(24).fill(0); // records from older versions
  return day;
};

/** Splits [startedAt, endedAt) at local hour boundaries (which includes midnight). */
export function splitParts(startedAt, endedAt) {
  const parts = [];
  for (let from = startedAt; from < endedAt;) {
    const to = Math.min(endedAt, nextLocalHour(from));
    parts.push({ date: dayKey(from), hour: new Date(from).getHours(), ms: to - from });
    from = to;
  }
  return parts;
}

function applyPart(day, part, domain, estimated) {
  day.totalMs += part.ms;
  if (estimated) {
    day.estimatedMs += part.ms;
    day.estimatedByDomain ??= {};
    day.estimatedByDomain[domain] = (day.estimatedByDomain[domain] ?? 0) + part.ms;
  }
  day.hours[part.hour] += part.ms;
  day.domains[domain] = (day.domains[domain] ?? 0) + part.ms;
}

/** The last `days` local day keys, oldest first. */
export function datesForRange(nowMs, days) {
  const dates = [];
  for (let i = days - 1; i >= 0; i--) { const d = new Date(nowMs); d.setDate(d.getDate() - i); dates.push(dayKey(d.getTime())); }
  return dates;
}

const FLOOR_KEY = 'statsFloor';

export class StatsStore {
  constructor(storage) { this.storage = storage; }

  /** Adds a closed segment, split per local hour so each hour and each day gets its own share. */
  async addSegment({ domain, startedAt, endedAt, estimated }) {
    startedAt = await this.clipStart(domain, startedAt);
    if (!(endedAt > startedAt)) return;
    const parts = splitParts(startedAt, endedAt);
    const keys = [...new Set(parts.map(p => 'stats:' + p.date))];
    const got = await this.storage.get(keys);
    const days = new Map(keys.map(k => [k, normalizeDay(got[k], k.slice(6))]));
    for (const p of parts) applyPart(days.get('stats:' + p.date), p, domain, estimated);
    await this.storage.set(Object.fromEntries([...days].map(([k, d]) => [k, d])));
  }

  async getDay(ms) {
    const key = 'stats:' + dayKey(ms);
    const got = await this.storage.get(key);
    return normalizeDay(got[key], dayKey(ms));
  }

  /**
   * The last `days` local days, oldest first (always `days` entries, empty days included).
   * `live` = the currently open segment {domain, startedAt, endedAt}; it is merged into the result in memory only.
   */
  async getRange(nowMs, days, live = null) {
    const dates = datesForRange(nowMs, days);
    const got = await this.storage.get(dates.map(d => 'stats:' + d));
    const result = dates.map(date => normalizeDay(got['stats:' + date], date));
    const liveStart = live ? await this.clipStart(live.domain, live.startedAt) : 0;
    if (live && live.endedAt > liveStart) {
      for (const p of splitParts(liveStart, live.endedAt)) {
        const day = result.find(r => r.date === p.date);
        if (day) applyPart(day, p, live.domain, !!live.estimated);
      }
    }
    return result;
  }

  // ---- deletion ----
  // Time that was already running when the user deleted (the still-open visit) must not reappear when that visit ends,
  // so deletions record a "cleared at" floor; anything before it is ignored for the affected scope.

  /** Earliest moment from which time for `domain` may still be counted. */
  async clipStart(domain, startedAt) {
    const f = (await this.storage.get(FLOOR_KEY))[FLOOR_KEY];
    return f ? Math.max(startedAt, f.all ?? 0, f.domains?.[domain] ?? 0) : startedAt;
  }

  async #setFloor(nowMs, domain = null) {
    const f = (await this.storage.get(FLOOR_KEY))[FLOOR_KEY] ?? { all: 0, domains: {} };
    f.domains ??= {};
    if (domain) f.domains[domain] = nowMs; else f.all = nowMs;
    await this.storage.set({ [FLOOR_KEY]: f });
  }

  /** Deletes everything. */
  async deleteAll(nowMs) {
    const keys = Object.keys(await this.storage.get(null)).filter(k => k.startsWith('stats:'));
    if (keys.length) await this.storage.remove(keys);
    await this.#setFloor(nowMs);
  }

  /** Deletes the given local days (keys like "2026-12-12"). */
  async deleteDays(dates, nowMs) {
    await this.storage.remove(dates.map(d => 'stats:' + d));
    if (dates.includes(dayKey(nowMs))) await this.#setFloor(nowMs);
  }

  /**
   * Removes one site from the given days. Totals, the per-site list and the estimated share stay exact; the hourly
   * chart is reduced proportionally because hours are not stored per site.
   */
  async deleteDomain(domain, dates, nowMs) {
    const keys = dates.map(d => 'stats:' + d);
    const got = await this.storage.get(keys);
    const toSet = {}, toRemove = [];
    for (const k of keys) {
      if (!got[k]) continue;
      const day = normalizeDay(got[k], k.slice(6));
      const ms = day.domains[domain];
      if (!ms) continue;
      const remaining = day.totalMs - ms;
      if (remaining <= 0) { toRemove.push(k); continue; }
      const ratio = remaining / day.totalMs;
      day.hours = day.hours.map(h => Math.round(h * ratio));
      // exact when the per-site estimated split is known (records written since deletion support), else proportional
      const est = day.estimatedByDomain?.[domain];
      day.estimatedMs = est !== undefined ? Math.max(0, day.estimatedMs - est) : Math.round(day.estimatedMs * ratio);
      if (day.estimatedByDomain) delete day.estimatedByDomain[domain];
      day.totalMs = remaining;
      delete day.domains[domain];
      toSet[k] = day;
    }
    if (Object.keys(toSet).length) await this.storage.set(toSet);
    if (toRemove.length) await this.storage.remove(toRemove);
    if (dates.includes(dayKey(nowMs))) await this.#setFloor(nowMs, domain);
  }

  async prune(nowMs) {
    const all = await this.storage.get(null);
    const cutoff = dayKey(nowMs - KEEP_DAYS * 86_400_000);
    const stale = Object.keys(all).filter(k => k.startsWith('stats:') && k.slice(6) < cutoff);
    if (stale.length) await this.storage.remove(stale);
  }
}
