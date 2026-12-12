export function fmtDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

export const STATUS_TEXT = {
  tracking: ['Tracking', 'ok'],
  paused: ['Paused', 'warn'],
  disabled: ['Off', 'off'],
  idle: ['Idle', 'warn'],
  waiting: ['Waiting', 'off'],
};

export const STATUS_HINT = {
  tracking: 'Only the active tab in the focused window is counted.',
  paused: 'Nothing is being recorded.',
  disabled: 'Tracking is turned off in settings.',
  idle: 'No keyboard/mouse input, or the screen is locked.',
  waiting: 'Browser not focused, or the page is private, restricted or excluded.',
};

export function connectionText(c) {
  if (!c) return 'Unknown';
  if (c.state === 'connected') return c.pending ? `Connected · ${c.pending} pending` : 'Connected to Nivora Pulse';
  if (c.state === 'unavailable') return `App not reachable · ${c.pending} event${c.pending === 1 ? '' : 's'} buffered`;
  return c.pending ? `Not yet connected · ${c.pending} buffered` : 'Not yet connected';
}
