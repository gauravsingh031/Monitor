import { fmtDuration, STATUS_TEXT, connectionText } from './format.js';
import { summarize, hourlySeries, dailySeries, toCsv } from './dashboard-model.js';

const $ = id => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';
const TOP_N = 15;

let days = Number(new URLSearchParams(location.search).get('days')) || 7;
let data = null;
let showAll = false;

async function load() {
  const next = await chrome.runtime.sendMessage({ type: 'getDashboard', days });
  if (next && !next.error) { data = next; render(); }
}

function el(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  Object.assign(n, props);
  n.append(...children);
  return n;
}

function render() {
  const [label, cls] = STATUS_TEXT[data.status] ?? ['Unknown', 'off'];
  $('status').textContent = label;
  $('status').className = 'pill ' + cls;
  $('sub').textContent = `${data.browser} · ${connectionText(data.connection)}`;
  for (const b of document.querySelectorAll('[data-days]')) b.classList.toggle('active', Number(b.dataset.days) === days);

  const s = summarize(data.days);
  renderTiles(s);
  renderChart();
  renderSites(s);
}

function tile(label, value, note) {
  return el('div', { className: 'tile' }, el('div', { className: 'label', textContent: label }),
    el('div', { className: 'big', textContent: value }), el('div', { className: 'hint', textContent: note ?? '' }));
}

function renderTiles(s) {
  const t = $('tiles');
  t.replaceChildren(
    tile(days === 1 ? 'Tracked today' : `Tracked, last ${days} days`, fmtDuration(s.totalMs),
      s.estimatedMs ? `${Math.round(s.estimatedShare * 100)}% estimated` : 'all observed'),
    tile(days === 1 ? 'Sites visited' : 'Daily average', days === 1 ? String(s.sites.length) : fmtDuration(s.avgPerActiveDayMs),
      days === 1 ? '' : `over ${s.activeDays} active day${s.activeDays === 1 ? '' : 's'}`),
    tile('Top site', s.topSite ?? '—', s.sites[0] ? `${fmtDuration(s.sites[0].ms)} · ${Math.round(s.sites[0].share * 100)}%` : ''),
    tile('Different sites', String(s.sites.length), data.trackFullUrl ? 'recorded with page paths' : 'domain-only mode'),
  );
}

function renderChart() {
  const today = data.days.length === 1;
  const series = today ? hourlySeries(data.days[0]) : dailySeries(data.days);
  $('chartTitle').textContent = today ? 'Today by hour' : `Per day, last ${days} days`;

  const W = 760, H = 200, padL = 46, padB = 24, padT = 10, padR = 8;
  const max = Math.max(...series.map(p => p.ms), 60_000);
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const barW = plotW / series.length;

  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  const add = (tag, attrs, text) => {
    const n = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (text !== undefined) n.textContent = text;
    svg.append(n);
    return n;
  };

  for (const f of [0, 0.5, 1]) {
    const y = padT + plotH * (1 - f);
    add('line', { x1: padL, x2: W - padR, y1: y, y2: y, class: 'grid' });
    add('text', { x: padL - 6, y: y + 4, class: 'axis', 'text-anchor': 'end' }, fmtDuration(max * f));
  }
  const labelEvery = Math.ceil(series.length / (today ? 12 : 10));
  series.forEach((p, i) => {
    const h = (p.ms / max) * plotH;
    const x = padL + i * barW;
    const bar = add('rect', { x: x + barW * 0.15, y: padT + plotH - h, width: Math.max(1, barW * 0.7), height: h, rx: 2, class: 'bar' });
    bar.append(Object.assign(document.createElementNS(SVG, 'title'), { textContent: `${p.title}: ${fmtDuration(p.ms)}` }));
    if (i % labelEvery === 0) add('text', { x: x + barW / 2, y: H - 6, class: 'axis', 'text-anchor': 'middle' }, p.label);
  });
  $('chart').replaceChildren(svg);
  $('chart').setAttribute('aria-label', `${$('chartTitle').textContent}. Total ${fmtDuration(series.reduce((a, p) => a + p.ms, 0))}.`);
}

function renderSites(s) {
  const rows = showAll ? s.sites : s.sites.slice(0, TOP_N);
  $('empty').hidden = s.sites.length > 0;
  $('more').hidden = s.sites.length <= TOP_N;
  $('more').textContent = showAll ? 'Show top 15' : `Show all ${s.sites.length}`;
  $('sites').replaceChildren(...rows.map((r, i) => {
    const bar = el('div', { className: 'meter' }, el('span', { style: `width:${Math.max(2, Math.round(r.share * 100))}%` }));
    return el('tr', {}, el('td', { textContent: String(i + 1) }), el('td', { textContent: r.domain, className: 'domain' }),
      el('td', { textContent: fmtDuration(r.ms), className: 'num' }),
      el('td', {}, bar, el('span', { className: 'pct', textContent: `${Math.round(r.share * 100)}%` })),
      el('td', {}, el('button', { className: 'secondary small danger-btn', textContent: 'Delete', title: `Delete ${r.domain} from this period`,
        onclick: () => removeSite(r.domain, r.ms) })));
  }));
}

const periodName = () => (days === 1 ? 'today' : `the last ${days} days`);

async function remove(request, confirmText, doneText) {
  if (!confirm(confirmText)) return;
  const next = await chrome.runtime.sendMessage({ type: 'deleteStats', days, ...request });
  const msg = $('delMsg');
  if (!next || next.error) { msg.textContent = 'Could not delete: ' + (next?.error ?? 'no response'); msg.className = 'msg err'; return; }
  data = next; render();
  msg.textContent = doneText; msg.className = 'msg ok';
}

const removeSite = (domain, ms) => remove({ scope: 'site', domain },
  `Delete ${domain} (${fmtDuration(ms)}) from ${periodName()}?\n\nThis cannot be undone. Copies already sent to the Nivora Pulse Windows app are not removed.`,
  `Deleted ${domain} from ${periodName()}.`);

$('delRange').addEventListener('click', () => remove({ scope: 'range' },
  `Delete ALL tracked data for ${periodName()}?\n\nThis cannot be undone. Copies already sent to the Nivora Pulse Windows app are not removed.`,
  `Deleted data for ${periodName()}.`));
$('delAll').addEventListener('click', () => remove({ scope: 'all' },
  'Delete ALL tracked data stored in this extension, for every day?\n\nThis cannot be undone. Copies already sent to the Nivora Pulse Windows app are not removed.',
  'Deleted all data.'));

for (const b of document.querySelectorAll('[data-days]')) {
  b.addEventListener('click', () => { days = Number(b.dataset.days); history.replaceState(null, '', `?days=${days}`); showAll = false; load(); });
}
$('more').addEventListener('click', () => { showAll = !showAll; render(); });
$('settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('export').addEventListener('click', () => {
  if (!data) return;
  const url = URL.createObjectURL(new Blob([toCsv(data.days)], { type: 'text/csv' }));
  const a = el('a', { href: url, download: `nivora-pulse-${data.days.at(-1).date}-last-${days}d.csv` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

load();
setInterval(() => { if (!document.hidden) load(); }, 10_000);
