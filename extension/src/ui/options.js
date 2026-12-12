import { connectionText } from './format.js';

const $ = id => document.getElementById(id);
const send = msg => chrome.runtime.sendMessage(msg);
let loaded = null;

function fill(state) {
  const s = state.settings;
  loaded = s;
  $('enabled').checked = s.enabled;
  document.querySelector(`input[name=mode][value=${s.trackFullUrl ? 'url' : 'domain'}]`).checked = true;
  $('idle').value = s.idleThresholdSec;
  $('excluded').value = s.excludedDomains.join('\n');
  renderConnection(state.connection);
}

function renderConnection(c) {
  $('connText').textContent = connectionText(c);
  $('connErr').textContent = c?.state === 'unavailable'
    ? `${c.lastError ?? ''} — is the Nivora Pulse app installed and running? (see docs/INSTALL.md)` : '';
}

function msg(text, kind) { const el = $('saveMsg'); el.textContent = text; el.className = 'msg ' + (kind ?? ''); }

$('save').addEventListener('click', async () => {
  const wantsUrl = document.querySelector('input[name=mode]:checked').value === 'url';
  if (wantsUrl && !loaded.trackFullUrl &&
      !confirm('Record the page path as well as the domain?\n\nQuery strings and fragments are still removed, but paths can reveal what you read.')) return;
  const patch = {
    enabled: $('enabled').checked,
    trackFullUrl: wantsUrl,
    idleThresholdSec: Number($('idle').value),
    excludedDomains: $('excluded').value.split(/[\r\n,;]+/).map(s => s.trim()).filter(Boolean),
  };
  const next = await send({ type: 'updateSettings', patch });
  if (next?.error) return msg(next.error, 'err');
  fill(next);
  msg('Saved.', 'ok');
});

$('test').addEventListener('click', async () => {
  $('connText').textContent = 'Testing…';
  const next = await send({ type: 'testConnection' });
  if (next && !next.error) renderConnection(next.connection);
});

send({ type: 'getState' }).then(s => { if (s && !s.error) fill(s); });
