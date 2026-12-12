import { fmtDuration, STATUS_TEXT, STATUS_HINT, connectionText } from './format.js';

const $ = id => document.getElementById(id);
let state = null;
let receivedAt = 0;

const send = msg => chrome.runtime.sendMessage(msg);

async function refresh() {
  const next = await send({ type: 'getState' });
  if (next && !next.error) { state = next; receivedAt = Date.now(); }
  render();
}

function render() {
  if (!state) return;
  const [label, cls] = STATUS_TEXT[state.status] ?? ['Unknown', 'off'];
  $('status').textContent = label;
  $('status').className = 'pill ' + cls;
  $('hint').textContent = STATUS_HINT[state.status] ?? '';

  const live = state.status === 'tracking' ? Date.now() - receivedAt : 0; // state.* was captured receivedAt ms ago
  const cur = state.current;
  $('site').textContent = cur ? (cur.url ?? cur.domain) : '—';
  $('visit').textContent = cur ? fmtDuration(state.now - cur.startedAt + live) : '—';
  $('today').textContent = fmtDuration(state.todayMs + live);

  const top = $('top');
  top.replaceChildren(...state.topDomains.map(([domain, ms]) => {
    const li = document.createElement('li');
    const a = document.createElement('span'); a.textContent = domain;
    const b = document.createElement('span'); b.textContent = fmtDuration(ms);
    li.append(a, b);
    return li;
  }));

  const goals = [...state.goals].sort((a, b) => ({ exceeded: 0, warning: 1, met: 2, progress: 3, ok: 4 })[a.state] - ({ exceeded: 0, warning: 1, met: 2, progress: 3, ok: 4 })[b.state]).slice(0, 3);
  $('goalsBox').hidden = goals.length === 0;
  $('goals').replaceChildren(...goals.map(g => {
    const li = document.createElement('li');
    const a = document.createElement('span'); a.textContent = `${g.type === 'limit' ? '≤' : '≥'} ${fmtDuration(g.limitMs)} ${g.label}`;
    const b = document.createElement('span'); b.textContent = `${fmtDuration(g.usedMs)} · ${{ ok: 'ok', warning: 'close', exceeded: 'over', progress: 'in progress', met: 'met' }[g.state]}`;
    if (g.state === 'exceeded') b.style.color = 'var(--bad)'; else if (g.state === 'warning') b.style.color = 'var(--warn)'; else if (g.state === 'met') b.style.color = 'var(--teal)';
    li.append(a, b);
    return li;
  }));

  const toggle = $('toggle');
  toggle.disabled = !state.settings.enabled;
  toggle.textContent = state.settings.paused ? 'Resume tracking' : 'Pause tracking';
  $('conn').textContent = connectionText(state.connection);
}

$('toggle').addEventListener('click', async () => {
  const next = await send({ type: 'updateSettings', patch: { paused: !state.settings.paused } });
  if (next && !next.error) { state = next; receivedAt = Date.now(); render(); }
});
$('dashboard').addEventListener('click', () => { chrome.tabs.create({ url: chrome.runtime.getURL('src/ui/dashboard.html') }); window.close(); });
$('settings').addEventListener('click', () => { chrome.runtime.openOptionsPage(); window.close(); });

refresh();
setInterval(render, 1000);
setInterval(refresh, 5000);
