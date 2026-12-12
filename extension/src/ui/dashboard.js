import { fmtDuration, STATUS_TEXT, connectionText } from './format.js';
import { summarize, hourlySeries, dailySeries, dailyStacks, toCsv, CATEGORIES, categorize, categoryTotals, categorySplit, focusScore, focusLabel } from './dashboard-model.js';
import { defaultCategory } from '../core/categories.js';

const $ = id => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';
const TOP_N = 15;
// Colour is never the only cue: every category also has a text label (legend, table, tooltips).
const COLOR = { Work: '#0d9488', Learning: '#2563eb', Social: '#d97706', Entertainment: '#c026d3', Other: '#9ca3af' };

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

const patchSettings = patch => chrome.runtime.sendMessage({ type: 'updateSettings', patch });

function render() {
  const [label, cls] = STATUS_TEXT[data.status] ?? ['Unknown', 'off'];
  $('status').textContent = label;
  $('status').className = 'pill ' + cls;
  $('sub').textContent = `${data.browser} · ${connectionText(data.connection)}`;
  for (const b of document.querySelectorAll('[data-days]')) b.classList.toggle('active', Number(b.dataset.days) === days);

  const s = summarize(data.days);
  const totals = categoryTotals(data.days, data.categoryOverrides);
  renderTiles(s, totals);
  renderSplit(totals);
  renderChart();
  renderGoals(s);
  renderSites(s);
}

// ---------- tiles ----------
function tile(label, value, note, extra) {
  return el('div', { className: 'tile' }, el('div', { className: 'label', textContent: label }),
    el('div', { className: 'big', textContent: value }), el('div', { className: 'hint', textContent: note ?? '' }), ...(extra ? [extra] : []));
}

function renderTiles(s, totals) {
  const score = focusScore(totals);
  const scoreTile = tile('Focus score', score === null ? '—' : String(score), focusLabel(score));
  if (score !== null) scoreTile.classList.add(score >= 70 ? 'good' : score >= 40 ? 'mid' : 'low');
  $('tiles').replaceChildren(
    tile(days === 1 ? 'Tracked today' : `Tracked, last ${days} days`, fmtDuration(s.totalMs), s.estimatedMs ? `${Math.round(s.estimatedShare * 100)}% estimated` : 'all observed'),
    scoreTile,
    tile('Top site', s.topSite ?? '—', s.sites[0] ? `${fmtDuration(s.sites[0].ms)} · ${Math.round(s.sites[0].share * 100)}%` : ''),
    tile(days === 1 ? 'Sites visited' : 'Daily average', days === 1 ? String(s.sites.length) : fmtDuration(s.avgPerActiveDayMs),
      days === 1 ? (data.trackFullUrl ? 'with page paths' : 'domain-only mode') : `over ${s.activeDays} active day${s.activeDays === 1 ? '' : 's'}`),
  );
}

// ---------- category split ----------
function renderSplit(totals) {
  const split = categorySplit(totals);
  const total = split.reduce((a, c) => a + c.ms, 0);
  $('split').replaceChildren(...split.filter(c => c.ms > 0).map(c => el('span', {
    style: `width:${(c.share * 100).toFixed(2)}%;background:${COLOR[c.category]}`, title: `${c.category}: ${fmtDuration(c.ms)} (${Math.round(c.share * 100)}%)`,
  })));
  $('split').classList.toggle('empty', total === 0);
  $('legend').replaceChildren(...split.map(c => el('span', { className: 'legend-item' },
    el('i', { style: `background:${COLOR[c.category]}` }), `${c.category} `, el('b', { textContent: fmtDuration(c.ms) }), ` · ${Math.round(c.share * 100)}%`)));
  const score = focusScore(totals);
  $('focusNote').textContent = score === null ? 'Nothing to score yet.'
    : `Focus score ${score}/100 (${focusLabel(score)}): Work and Learning count fully, Other half, Social and Entertainment not at all.`;
}

// ---------- chart ----------
function renderChart() {
  const today = data.days.length === 1;
  $('chartTitle').textContent = today ? 'Today by hour' : `Per day, last ${days} days (by category)`;
  const series = today ? hourlySeries(data.days[0]) : dailyStacks(data.days, data.categoryOverrides);

  const W = 760, H = 200, padL = 46, padB = 24, padT = 10, padR = 8;
  const max = Math.max(...series.map(p => p.ms), 60_000);
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const barW = plotW / series.length;

  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const add = (parent, tag, attrs, text) => {
    const n = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (text !== undefined) n.textContent = text;
    parent.append(n);
    return n;
  };
  for (const f of [0, 0.5, 1]) {
    const y = padT + plotH * (1 - f);
    add(svg, 'line', { x1: padL, x2: W - padR, y1: y, y2: y, class: 'grid' });
    add(svg, 'text', { x: padL - 6, y: y + 4, class: 'axis', 'text-anchor': 'end' }, fmtDuration(max * f));
  }
  const labelEvery = Math.ceil(series.length / (today ? 12 : 10));
  series.forEach((p, i) => {
    const x = padL + i * barW;
    const g = add(svg, 'g', {});
    const bx = x + barW * 0.15, bw = Math.max(1, barW * 0.7);
    if (p.parts) {
      let y = padT + plotH;
      for (const c of CATEGORIES) {
        const h = (p.parts[c] / max) * plotH;
        if (h > 0) { y -= h; add(g, 'rect', { x: bx, y, width: bw, height: h, fill: COLOR[c] }); }
      }
      const tip = CATEGORIES.filter(c => p.parts[c] > 0).map(c => `${c} ${fmtDuration(p.parts[c])}`).join(', ');
      g.append(Object.assign(document.createElementNS(SVG, 'title'), { textContent: `${p.title}: ${fmtDuration(p.ms)}${tip ? ' (' + tip + ')' : ''}` }));
    } else {
      const h = (p.ms / max) * plotH;
      add(g, 'rect', { x: bx, y: padT + plotH - h, width: bw, height: h, rx: 2, class: 'bar' });
      g.append(Object.assign(document.createElementNS(SVG, 'title'), { textContent: `${p.title}: ${fmtDuration(p.ms)}` }));
    }
    if (i % labelEvery === 0) add(svg, 'text', { x: x + barW / 2, y: H - 6, class: 'axis', 'text-anchor': 'middle' }, p.label);
  });
  $('chart').replaceChildren(svg);
  $('chart').setAttribute('aria-label', `${$('chartTitle').textContent}. Total ${fmtDuration(series.reduce((a, p) => a + p.ms, 0))}.`);
}

// ---------- goals ----------
const STATE_TEXT = { ok: 'On track', warning: 'Close to limit', exceeded: 'Limit reached', progress: 'In progress', met: 'Target met' };

function renderGoals(s) {
  const items = data.goals;
  $('goalsEmpty').hidden = items.length > 0;
  $('goals').replaceChildren(...items.map(g => {
    const pct = Math.min(100, Math.round(g.ratio * 100));
    const meter = el('div', { className: `meter goal-${g.state}` }, el('span', { style: `width:${Math.max(2, pct)}%` }));
    return el('div', { className: 'goal' },
      el('div', { className: 'goal-head' },
        el('span', { className: 'goal-name', textContent: `${g.type === 'limit' ? 'At most' : 'At least'} ${fmtDuration(g.limitMs)} · ${g.label}` }),
        el('span', { className: `goal-state ${g.state}`, textContent: `${STATE_TEXT[g.state]} · ${fmtDuration(g.usedMs)} (${Math.round(g.ratio * 100)}%)` }),
        el('button', { className: 'secondary small', textContent: 'Remove', title: 'Remove this goal', onclick: () => saveGoals(data.goals.filter(x => x.id !== g.id)) })),
      meter);
  }));
  $('gCat').replaceChildren(...CATEGORIES.map(c => el('option', { value: c, textContent: c })));
  $('siteList').replaceChildren(...s.sites.slice(0, 50).map(r => el('option', { value: r.domain })));
  $('gNotify').checked = data.goalNotifications;
}

const bare = g => ({ id: g.id, type: g.type, scope: g.scope, target: g.target, minutes: g.minutes });

async function saveGoals(goals, okText) {
  const msg = $('goalMsg');
  const next = await patchSettings({ goals: goals.map(bare) });
  if (!next || next.error) { msg.textContent = 'Could not save: ' + (next?.error ?? 'no response'); msg.className = 'msg err'; return false; }
  await load();
  msg.textContent = okText ?? 'Saved.'; msg.className = 'msg ok';
  return true;
}

$('gScope').addEventListener('change', () => {
  const site = $('gScope').value === 'site';
  $('gSite').hidden = !site; $('gCat').hidden = site;
});

$('goalForm').addEventListener('submit', async e => {
  e.preventDefault();
  const scope = $('gScope').value;
  const target = scope === 'site' ? $('gSite').value.trim() : $('gCat').value;
  const minutes = Number($('gMinutes').value);
  const msg = $('goalMsg');
  if (!target) { msg.textContent = 'Enter a site, e.g. youtube.com.'; msg.className = 'msg err'; return; }
  if (!(minutes >= 1 && minutes <= 1440)) { msg.textContent = 'Minutes must be between 1 and 1440.'; msg.className = 'msg err'; return; }
  const goal = { id: 'g' + Date.now().toString(36), type: $('gType').value, scope, target, minutes };
  if (data.goals.length >= 20) { msg.textContent = 'You can have at most 20 goals.'; msg.className = 'msg err'; return; }
  if (await saveGoals([...data.goals, goal], 'Goal added.')) $('gSite').value = '';
});

$('gNotify').addEventListener('change', async () => {
  const msg = $('goalMsg');
  const want = $('gNotify').checked;
  if (want) {
    // 'notifications' is an optional permission: ask now, in response to this click.
    const granted = await chrome.permissions.request({ permissions: ['notifications'] });
    if (!granted) { $('gNotify').checked = false; msg.textContent = 'Notifications were not allowed, so alerts stay off.'; msg.className = 'msg err'; return; }
  }
  await patchSettings({ goalNotifications: want });
  msg.textContent = want ? 'Notifications on.' : 'Notifications off.'; msg.className = 'msg ok';
});

// ---------- top sites + category editing ----------
function renderSites(s) {
  const rows = showAll ? s.sites : s.sites.slice(0, TOP_N);
  $('empty').hidden = s.sites.length > 0;
  $('more').hidden = s.sites.length <= TOP_N;
  $('more').textContent = showAll ? 'Show top 15' : `Show all ${s.sites.length}`;
  $('sites').replaceChildren(...rows.map((r, i) => {
    const cat = categorize(r.domain, data.categoryOverrides);
    const select = el('select', { className: 'cat-select', title: `Category of ${r.domain}`, onchange: () => setCategory(r.domain, select.value) },
      ...CATEGORIES.map(c => el('option', { value: c, textContent: c, selected: c === cat })));
    select.style.borderLeft = `4px solid ${COLOR[cat]}`;
    const bar = el('div', { className: 'meter' }, el('span', { style: `width:${Math.max(2, Math.round(r.share * 100))}%` }));
    return el('tr', {}, el('td', { textContent: String(i + 1) }), el('td', { textContent: r.domain, className: 'domain' }), el('td', {}, select),
      el('td', { textContent: fmtDuration(r.ms), className: 'num' }),
      el('td', {}, bar, el('span', { className: 'pct', textContent: `${Math.round(r.share * 100)}%` })),
      el('td', {}, el('button', { className: 'secondary small danger-btn', textContent: 'Delete', title: `Delete ${r.domain} from this period`, onclick: () => removeSite(r.domain, r.ms) })));
  }));
}

async function setCategory(domain, category) {
  const overrides = { ...data.categoryOverrides };
  if (category === defaultCategory(domain)) delete overrides[domain]; else overrides[domain] = category; // back to the default = no override
  const next = await patchSettings({ categoryOverrides: overrides });
  if (next && !next.error) await load();
}

// ---------- deletion ----------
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

// ---------- chrome ----------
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
setInterval(() => { if (!document.hidden && !document.activeElement?.matches?.('select, input')) load(); }, 10_000);
