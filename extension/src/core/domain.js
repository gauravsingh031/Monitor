// Pure URL/domain helpers. Nothing here touches chrome.* so it is trivially testable.

export const MAX_URL_LENGTH = 2048;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_RE = /^[0-9a-f]{16,}$/i;
// Long opaque strings that contain at least one digit look like tokens / ids / reset codes.
const TOKEN_RE = /^(?=.*\d)[A-Za-z0-9_-]{24,}$/;

/** Normalizes user input such as "*.Example.com." into "example.com". Returns null when invalid. */
export function normalizeDomain(input) {
  if (typeof input !== 'string') return null;
  let d = input.trim().toLowerCase();
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, ''); // tolerate pasted URLs
  d = d.split(/[/?#]/)[0];
  d = d.replace(/^\*\./, '').replace(/^\.+/, '').replace(/\.+$/, '');
  if (!d || d.length > 253) return null;
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d+)?$/.test(d)) return null;
  return d;
}

function redactSegment(segment) {
  let s = segment;
  try { s = decodeURIComponent(segment); } catch { /* keep raw */ }
  if (UUID_RE.test(s) || HEX_RE.test(s) || TOKEN_RE.test(s)) return ':redacted';
  return segment;
}

/**
 * Reduces a raw tab URL to what we are willing to record.
 * - only http(s) is trackable (chrome://, edge://, file:, about:, extension pages are "restricted" -> null)
 * - credentials, query string and fragment are ALWAYS dropped
 * - in domain-only mode the url is null
 * - in full-URL mode the path is kept, with token-looking segments redacted
 * @returns {{domain: string, url: string|null}|null}
 */
export function sanitizeUrl(rawUrl, { fullUrl = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  let u;
  try { u = new URL(rawUrl); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const domain = u.hostname.replace(/\.$/, '').toLowerCase();
  if (!domain) return null;
  if (!fullUrl) return { domain, url: null };
  const path = u.pathname.split('/').map(redactSegment).join('/');
  let url = `${u.protocol}//${u.host}${path}`;
  if (url.length > MAX_URL_LENGTH) url = url.slice(0, MAX_URL_LENGTH);
  return { domain, url };
}

/** True when `domain` is `target` or one of its subdomains. */
export function domainMatches(domain, target) {
  const host = domain.replace(/:\d+$/, '');
  const t = target.replace(/:\d+$/, '');
  return host === t || host.endsWith('.' + t);
}

/** True when `domain` equals an excluded entry or is a subdomain of one. */
export function isExcluded(domain, excludedDomains) {
  if (!domain || !excludedDomains?.length) return false;
  const host = domain.replace(/:\d+$/, '');
  return excludedDomains.some(d => {
    const e = d.replace(/:\d+$/, '');
    return host === e || host.endsWith('.' + e);
  });
}
