// Per-day local aggregates used by the popup and the dashboard. Stored in chrome.storage.local,
// never sent anywhere. The Windows app's SQLite database remains the authoritative long-term history.

const KEEP_DAYS = 90;

export const dayKey = ms => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export const startOfLocalDay = ms => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };

const nextLocalHour = ms => { const d = new Date(ms); d.setHours(d.getHours() + 1, 0, 0, 0); return d.getTime(); };

const emptyDay = date => ({ date, totalMs: 0, estimatedMs: 0, domains: {}, hours: new Array(24).fill(0) });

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
  if (estimated) day.estimatedMs += part.ms;
  day.hours[part.hour] += part.ms;
  day.domains[domain] = (day.domains[domain] ?? 0) + part.ms;
}

export class StatsStore {
  constructor(storage) { this.storage = storage; }

  /** Adds a closed segment, split per local hour so each hour and each day gets its own share. */
  async addSegment({ domain, startedAt, endedAt, estimated }) {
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
    const dates = [];
    for (let i = days - 1; i >= 0; i--) { const d = new Date(nowMs); d.setDate(d.getDate() - i); dates.push(dayKey(d.getTime())); }
    const got = await this.storage.get(dates.map(d => 'stats:' + d));
    const result = dates.map(date => normalizeDay(got['stats:' + date], date));
    if (live && live.endedAt > live.startedAt) {
      for (const p of splitParts(live.startedAt, live.endedAt)) {
        const day = result.find(r => r.date === p.date);
        if (day) applyPart(day, p, live.domain, !!live.estimated);
      }
    }
    return result;
  }

  async prune(nowMs) {
    const all = await this.storage.get(null);
    const cutoff = dayKey(nowMs - KEEP_DAYS * 86_400_000);
    const stale = Object.keys(all).filter(k => k.startsWith('stats:') && k.slice(6) < cutoff);
    if (stale.length) await this.storage.remove(stale);
  }
}
