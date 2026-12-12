// Site categories + focus score. Pure. Categories are applied at VIEW time on top of per-domain statistics, so changing
// a category re-labels history immediately and nothing has to be re-computed or migrated.

export const CATEGORIES = Object.freeze(['Work', 'Learning', 'Social', 'Entertainment', 'Other']);

/** How much of the time in a category counts towards the focus score (0..1). Other is neutral. */
export const CATEGORY_WEIGHT = Object.freeze({ Work: 1, Learning: 1, Other: 0.5, Social: 0, Entertainment: 0 });

const GROUPS = {
  Work: ['github.com', 'gitlab.com', 'bitbucket.org', 'atlassian.net', 'atlassian.com', 'stackoverflow.com', 'stackexchange.com',
    'office.com', 'microsoft365.com', 'sharepoint.com', 'teams.microsoft.com', 'outlook.com', 'live.com', 'slack.com', 'notion.so',
    'figma.com', 'trello.com', 'asana.com', 'linear.app', 'monday.com', 'docs.google.com', 'drive.google.com', 'mail.google.com',
    'calendar.google.com', 'meet.google.com', 'sheets.google.com', 'zoom.us', 'dev.azure.com', 'visualstudio.com', 'azure.com',
    'aws.amazon.com', 'cloud.google.com', 'vercel.com', 'netlify.com', 'npmjs.com', 'nuget.org', 'localhost', '127.0.0.1',
    'claude.ai', 'anthropic.com', 'openai.com', 'chatgpt.com', 'postman.com', 'salesforce.com', 'servicenow.com'],
  Learning: ['wikipedia.org', 'coursera.org', 'udemy.com', 'edx.org', 'khanacademy.org', 'developer.mozilla.org', 'learn.microsoft.com',
    'docs.microsoft.com', 'w3schools.com', 'freecodecamp.org', 'pluralsight.com', 'arxiv.org', 'scholar.google.com', 'duolingo.com',
    'ted.com', 'docs.python.org', 'readthedocs.io', 'realpython.com', 'geeksforgeeks.org', 'leetcode.com', 'brilliant.org', 'medium.com'],
  Social: ['facebook.com', 'instagram.com', 'twitter.com', 'x.com', 'linkedin.com', 'reddit.com', 'tiktok.com', 'snapchat.com',
    'pinterest.com', 'whatsapp.com', 'discord.com', 'telegram.org', 'tumblr.com', 'threads.net', 'quora.com', 'messenger.com'],
  Entertainment: ['youtube.com', 'netflix.com', 'primevideo.com', 'hotstar.com', 'disneyplus.com', 'twitch.tv', 'spotify.com', 'hulu.com',
    '9gag.com', 'imdb.com', 'soundcloud.com', 'steampowered.com', 'epicgames.com', 'crunchyroll.com', 'vimeo.com', 'bilibili.com'],
};

export const DEFAULT_CATEGORY_MAP = Object.freeze(Object.fromEntries(
  Object.entries(GROUPS).flatMap(([category, domains]) => domains.map(d => [d, category]))));

/** The most specific key of `map` that equals `domain` or is a parent domain of it (longest wins), else null. */
function bestMatch(domain, map) {
  const host = domain.replace(/:\d+$/, '');
  let best = null;
  for (const key of Object.keys(map)) {
    if ((host === key || host.endsWith('.' + key)) && (best === null || key.length > best.length)) best = key;
  }
  return best;
}

export const defaultCategory = domain => DEFAULT_CATEGORY_MAP[bestMatch(domain, DEFAULT_CATEGORY_MAP)] ?? 'Other';

/** User overrides (domain -> category) beat the built-in map; subdomains inherit from the parent domain. */
export function categorize(domain, overrides = {}) {
  const o = bestMatch(domain, overrides);
  return o !== null ? overrides[o] : defaultCategory(domain);
}

export const emptyTotals = () => Object.fromEntries(CATEGORIES.map(c => [c, 0]));

/** Sums per-domain milliseconds of several days into per-category totals. */
export function categoryTotals(days, overrides = {}) {
  const totals = emptyTotals();
  const cache = new Map();
  for (const day of days) {
    for (const [domain, ms] of Object.entries(day.domains)) {
      let c = cache.get(domain);
      if (c === undefined) { c = categorize(domain, overrides); cache.set(domain, c); }
      totals[c] += ms;
    }
  }
  return totals;
}

/** 0..100: share of time spent productively. Work and Learning count fully, Other half, Social/Entertainment not at all. */
export function focusScore(totals) {
  const total = Object.values(totals).reduce((a, b) => a + b, 0);
  if (!total) return null;
  const weighted = Object.entries(totals).reduce((s, [c, ms]) => s + ms * (CATEGORY_WEIGHT[c] ?? 0.5), 0);
  return Math.round((100 * weighted) / total);
}

export const focusLabel = score => (score === null ? 'No data' : score >= 70 ? 'Focused' : score >= 40 ? 'Mixed' : 'Distracted');

/** Validates a user override map {domain: category}. */
export function normalizeOverrides(raw, normalizeDomain) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    const d = normalizeDomain(k);
    if (d && CATEGORIES.includes(v)) out[d] = v;
  }
  return out;
}
