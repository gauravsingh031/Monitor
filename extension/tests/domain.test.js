import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeUrl, normalizeDomain, isExcluded } from '../src/core/domain.js';
import { normalizeSettings, DEFAULT_SETTINGS } from '../src/core/settings.js';
import { fmtDuration } from '../src/ui/format.js';

test('domain-only mode (default) records no URL at all', () => {
  assert.deepEqual(sanitizeUrl('https://github.com/a/b?token=1#x'), { domain: 'github.com', url: null });
});

test('full-URL mode drops query, fragment and credentials', () => {
  const r = sanitizeUrl('https://user:pass@example.com:8443/docs/page?access_token=SECRET&x=1#frag', { fullUrl: true });
  assert.equal(r.url, 'https://example.com:8443/docs/page');
  assert.equal(r.domain, 'example.com');
  assert.ok(!JSON.stringify(r).match(/SECRET|pass|frag|access_token/));
});

test('full-URL mode redacts token/uuid/hex-looking path segments', () => {
  const r = sanitizeUrl('https://x.com/reset/3f2b8c1e-9a7d-4f55-8c2a-0123456789ab/a1b2c3d4e5f6a7b8c9d0/Abcdefghij1234567890XYZw/about', { fullUrl: true });
  assert.equal(r.url, 'https://x.com/reset/:redacted/:redacted/:redacted/about');
});

test('restricted and non-web pages are not trackable', () => {
  for (const u of ['chrome://settings', 'edge://extensions', 'about:blank', 'file:///c:/a.txt', 'chrome-extension://abc/x.html', 'javascript:1', '', undefined, 'garbage'])
    assert.equal(sanitizeUrl(u), null, String(u));
});

test('normalizeDomain accepts pasted URLs/wildcards and rejects junk', () => {
  assert.equal(normalizeDomain(' *.Example.COM. '), 'example.com');
  assert.equal(normalizeDomain('https://bank.com/login?x=1'), 'bank.com');
  for (const bad of ['', 'not a domain!', '/', null, 5]) assert.equal(normalizeDomain(bad), null);
});

test('exclusion matches the domain and its subdomains, not lookalikes', () => {
  const list = ['bank.com'];
  assert.ok(isExcluded('bank.com', list));
  assert.ok(isExcluded('login.bank.com', list));
  assert.ok(!isExcluded('notbank.com', list));
  assert.ok(!isExcluded('bank.com.evil.io', list));
});

test('settings default to privacy-first values and clamp bad input', () => {
  assert.equal(DEFAULT_SETTINGS.trackFullUrl, false);
  const s = normalizeSettings({ idleThresholdSec: 1, excludedDomains: ['A.com', 'a.com', '??'], trackFullUrl: 'yes' });
  assert.equal(s.idleThresholdSec, 15);
  assert.deepEqual(s.excludedDomains, ['a.com']);
  assert.equal(s.trackFullUrl, false);
  assert.equal(normalizeSettings({ idleThresholdSec: 99999 }).idleThresholdSec, 600);
});

test('duration formatting', () => {
  assert.equal(fmtDuration(0), '0s');
  assert.equal(fmtDuration(65_000), '1m 05s');
  assert.equal(fmtDuration(3_900_000), '1h 05m');
  assert.equal(fmtDuration(-5), '0s');
});
