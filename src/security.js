'use strict';

const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function normalizeHealthUrl(input) {
  const raw = String(input || '').trim();
  if (!raw || raw.length > 2048) {
    throw new Error('Enter a valid URL.');
  }
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Enter a valid URL.');
  }
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new Error('Only HTTP and HTTPS URLs are allowed.');
  }
  if (u.username || u.password) {
    throw new Error('URLs containing credentials are not allowed.');
  }
  if (u.search || u.hash) {
    throw new Error('Remove query strings and fragments from the base URL.');
  }
  const cleanPath = u.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith('/health')) {
    u.pathname = cleanPath || '/health';
  } else {
    u.pathname = `${cleanPath}/health`.replace(/^\/?/, '/');
  }
  return u.toString().replace(/\/$/, '/health');
}

function isPrivateIPv4(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  return (
    p[0] === 0 ||
    p[0] === 10 ||
    p[0] === 127 ||
    p[0] >= 224 ||
    (p[0] === 169 && p[1] === 254) ||
    (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
    (p[0] === 192 && p[1] === 168) ||
    (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
    (p[0] === 192 && p[1] === 0 && p[2] === 0)
  );
}

function isPrivateIPv6(ip) {
  const s = ip.toLowerCase();
  if (s.startsWith('::ffff:')) {
    const mapped = s.slice(7);
    if (net.isIPv4(mapped)) return isPrivateIPv4(mapped);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateIPv4(v4);
    }
  }
  return (
    s === '::' ||
    s === '::1' ||
    s.startsWith('fc') ||
    s.startsWith('fd') ||
    s.startsWith('fe8') ||
    s.startsWith('fe9') ||
    s.startsWith('fea') ||
    s.startsWith('feb') ||
    s.startsWith('ff') ||
    s.startsWith('::ffff:127.') ||
    s.startsWith('::ffff:10.') ||
    s.startsWith('::ffff:192.168.')
  );
}

async function assertPublicHost(urlString, lookupFn = dns.lookup) {
  const u = new URL(urlString);
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('Local and internal hosts are not allowed.');
  }
  if (net.isIP(host)) {
    if ((net.isIPv4(host) && isPrivateIPv4(host)) || (net.isIPv6(host) && isPrivateIPv6(host))) {
      throw new Error('Private or reserved IP addresses are not allowed.');
    }
    return;
  }
  const records = await lookupFn(host, { all: true, verbatim: true });
  if (
    !records.length ||
    records.some(r => (net.isIPv4(r.address) ? isPrivateIPv4(r.address) : isPrivateIPv6(r.address)))
  ) {
    throw new Error('The hostname resolves to a private or reserved address.');
  }
}

async function fetchHealth(urlString, options = {}) {
  const timeoutMs = options.timeoutMs ?? 8000;
  const checkHost = options.assertPublicHostImpl ?? assertPublicHost;
  const fetchFn = options.fetchImpl ?? fetch;

  let current = urlString;
  for (let redirects = 0; redirects <= 2; redirects++) {
    await checkHost(current);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchFn(current, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'user-agent': 'X-BOT-MD-KeepAlive/1.0', accept: 'application/json' }
      });
    } finally {
      clearTimeout(timer);
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location || redirects === 2) {
        return { status: response.status, ok: false, error: 'Redirect limit reached' };
      }
      current = new URL(location, current).toString();
      continue;
    }
    try {
      await response.body?.cancel();
    } catch {}
    return { status: response.status, ok: response.ok };
  }
  return { status: 0, ok: false, error: 'Too many redirects' };
}

module.exports = {
  sha256,
  safeEqual,
  normalizeHealthUrl,
  isPrivateIPv4,
  isPrivateIPv6,
  assertPublicHost,
  fetchHealth
};
