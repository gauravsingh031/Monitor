// Pure view-model helpers for the dashboard (no DOM, no chrome.*), so they can be unit-tested.

/** @param days array of {date, totalMs, estimatedMs, domains, hours} */
export function summarize(days) {
  const totalMs = days.reduce((s, d) => s + d.totalMs, 0);
  const estimatedMs = days.reduce((s, d) => s + d.estimatedMs, 0);
  const byDomain = new Map();
  for (const d of days) for (const [domain, ms] of Object.entries(d.domains)) byDomain.set(domain, (byDomain.get(domain) ?? 0) + ms);
  const sites = [...byDomain].map(([domain, ms]) => ({ domain, ms, share: totalMs ? ms / totalMs : 0 })).sort((a, b) => b.ms - a.ms);
  const activeDays = days.filter(d => d.totalMs > 0).length;
  return {
    totalMs, estimatedMs,
    estimatedShare: totalMs ? estimatedMs / totalMs : 0,
    activeDays,
    avgPerActiveDayMs: activeDays ? totalMs / activeDays : 0,
    sites,
    topSite: sites[0]?.domain ?? null,
  };
}

export const hourlySeries = day => day.hours.map((ms, h) => ({ label: String(h).padStart(2, '0'), title: `${String(h).padStart(2, '0')}:00–${String(h).padStart(2, '0')}:59`, ms }));

export const dailySeries = days => days.map(d => ({ label: d.date.slice(5), title: d.date, ms: d.totalMs }));

/** CSV of minutes per site per day. Values starting with = + - @ are neutralised against spreadsheet formula injection. */
export function toCsv(days) {
  const esc = v => {
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const rows = ['date,domain,minutes'];
  for (const d of days) {
    for (const [domain, ms] of Object.entries(d.domains).sort((a, b) => b[1] - a[1])) rows.push([d.date, domain, (ms / 60000).toFixed(2)].map(esc).join(','));
  }
  return rows.join('\n') + '\n';
}

// ---- categories ----
import { CATEGORIES, categorize, categoryTotals, focusScore, focusLabel } from '../core/categories.js';
export { CATEGORIES, categorize, categoryTotals, focusScore, focusLabel };

/** Per-category share of the period: [{category, ms, share}] in fixed category order. */
export function categorySplit(totals) {
  const total = Object.values(totals).reduce((a, b) => a + b, 0);
  return CATEGORIES.map(category => ({ category, ms: totals[category] ?? 0, share: total ? (totals[category] ?? 0) / total : 0 }));
}

/** Daily series split by category, for the stacked bar chart. */
export function dailyStacks(days, overrides) {
  return days.map(d => {
    const parts = categoryTotals([d], overrides);
    return { label: d.date.slice(5), title: d.date, ms: d.totalMs, parts };
  });
}
