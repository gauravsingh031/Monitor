// Per-day local aggregates used only by the popup ("today's tracked time"). Stored in chrome.storage.local,
// never sent anywhere. The authoritative history lives in the Windows app's SQLite database.

const KEEP_DAYS = 35;

export const dayKey = ms => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export const startOfLocalDay = ms => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };

const nextLocalMidnight = ms => { const d = new Date(ms); d.setHours(24, 0, 0, 0); return d.getTime(); };

export class StatsStore {
  constructor(storage) { this.storage = storage; }

  /** Adds a closed segment, splitting it at local midnight so each day gets its own share. */
  async addSegment({ domain, startedAt, endedAt, estimated }) {
    if (!(endedAt > startedAt)) return;
    const parts = [];
    for (let from = startedAt; from < endedAt;) {
      const to = Math.min(endedAt, nextLocalMidnight(from));
      parts.push({ key: 'stats:' + dayKey(from), ms: to - from });
      from = to;
    }
    const keys = [...new Set(parts.map(p => p.key))];
    const got = await this.storage.get(keys);
    for (const { key, ms } of parts) {
      const day = got[key] ?? { totalMs: 0, estimatedMs: 0, domains: {} };
      day.totalMs += ms;
      if (estimated) day.estimatedMs += ms;
      day.domains[domain] = (day.domains[domain] ?? 0) + ms;
      got[key] = day;
    }
    await this.storage.set(got);
  }

  async getDay(ms) {
    const key = 'stats:' + dayKey(ms);
    const got = await this.storage.get(key);
    return got[key] ?? { totalMs: 0, estimatedMs: 0, domains: {} };
  }

  async prune(nowMs) {
    const all = await this.storage.get(null);
    const cutoff = dayKey(nowMs - KEEP_DAYS * 86_400_000);
    const stale = Object.keys(all).filter(k => k.startsWith('stats:') && k.slice(6) < cutoff);
    if (stale.length) await this.storage.remove(stale);
  }
}
