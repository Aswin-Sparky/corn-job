'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;
const net = require('net');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_FILE = path.resolve(process.env.DATA_FILE || './data/store.json');
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || '';
const MAX_JOBS = Math.max(1, Number(process.env.MAX_JOBS_PER_CLIENT || 10));
const TIMEOUT_MS = Math.max(1000, Number(process.env.REQUEST_TIMEOUT_MS || 8000));
const TICK_MS = Math.max(1000, Number(process.env.SCHEDULER_TICK_MS || 5000));
const INTERVALS = new Set([1, 2]);

if (ADMIN_API_KEY.length < 32) {
  console.error('FATAL: Set ADMIN_API_KEY to a random secret of at least 32 characters.');
  process.exit(1);
}

const id = () => crypto.randomUUID();
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const safeEqual = (a, b) => {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
};

fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
if (!fs.existsSync(DATA_FILE)) {
  fs.writeFileSync(DATA_FILE, JSON.stringify({ clients: [], jobs: [] }, null, 2), { mode: 0o600 });
}
let store;
try {
  store = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  if (!Array.isArray(store.clients) || !Array.isArray(store.jobs)) throw new Error('Invalid store schema');
} catch (err) {
  console.error('Cannot read DATA_FILE:', err.message);
  process.exit(1);
}
let writeQueue = Promise.resolve();
function persist() {
  const snapshot = JSON.stringify(store, null, 2);
  writeQueue = writeQueue.then(async () => {
    const tmp = `${DATA_FILE}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, snapshot, { mode: 0o600 });
    await fs.promises.rename(tmp, DATA_FILE);
  });
  return writeQueue;
}

function adminOnly(req, res, next) {
  const supplied = req.get('x-admin-api-key') || '';
  if (!safeEqual(supplied, ADMIN_API_KEY)) return res.status(401).json({ error: 'Unauthorized' });
  next();
}
function clientOnly(req, res, next) {
  const supplied = req.get('x-client-token') || '';
  if (!supplied) return res.status(401).json({ error: 'Missing client token' });
  const client = store.clients.find(c => safeEqual(c.tokenHash, sha256(supplied)) && !c.revoked);
  if (!client) return res.status(401).json({ error: 'Invalid client token' });
  req.client = client;
  next();
}
function normalizeHealthUrl(input) {
  let u;
  try { u = new URL(String(input || '').trim()); } catch { throw new Error('Enter a valid URL.'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only HTTP and HTTPS URLs are allowed.');
  if (u.username || u.password) throw new Error('URLs containing credentials are not allowed.');
  if (u.search || u.hash) throw new Error('Remove query strings and fragments from the base URL.');
  const cleanPath = u.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith('/health')) u.pathname = cleanPath || '/health';
  else u.pathname = `${cleanPath}/health`.replace(/^\/?/, '/');
  return u.toString().replace(/\/$/, '/health');
}
function isPrivateIPv4(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  return p[0] === 0 || p[0] === 10 || p[0] === 127 || p[0] >= 224 ||
    (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
    (p[0] === 192 && p[1] === 168) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
    (p[0] === 192 && p[1] === 0 && p[2] === 0);
}
function isPrivateIPv6(ip) {
  const s = ip.toLowerCase();
  return s === '::' || s === '::1' || s.startsWith('fc') || s.startsWith('fd') ||
    s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb') ||
    s.startsWith('::ffff:127.') || s.startsWith('::ffff:10.') || s.startsWith('::ffff:192.168.');
}
async function assertPublicHost(urlString) {
  const u = new URL(urlString);
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) throw new Error('Local and internal hosts are not allowed.');
  if (net.isIP(host)) {
    if ((net.isIPv4(host) && isPrivateIPv4(host)) || (net.isIPv6(host) && isPrivateIPv6(host))) throw new Error('Private or reserved IP addresses are not allowed.');
    return;
  }
  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records.length || records.some(r => net.isIPv4(r.address) ? isPrivateIPv4(r.address) : isPrivateIPv6(r.address))) {
    throw new Error('The hostname resolves to a private or reserved address.');
  }
}
async function fetchHealth(urlString) {
  let current = urlString;
  for (let redirects = 0; redirects <= 2; redirects++) {
    await assertPublicHost(current);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let response;
    try {
      response = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'user-agent': 'X-BOT-MD-KeepAlive/1.0', 'accept': 'application/json' }
      });
    } finally { clearTimeout(timer); }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location || redirects === 2) return { status: response.status, ok: false, error: 'Redirect limit reached' };
      current = new URL(location, current).toString();
      continue;
    }
    try { await response.body?.cancel(); } catch {}
    return { status: response.status, ok: response.ok };
  }
  return { status: 0, ok: false, error: 'Too many redirects' };
}

app.get('/health', (_req, res) => res.json({ status: 'healthy', service: 'X-BOT-MD-KEEPALIVE', timestamp: Date.now(), uptime: Math.floor(process.uptime()) }));
app.get('/', (_req, res) => res.json({ service: 'X-BOT-MD-KEEPALIVE', status: 'active', version: '1.0.0' }));
app.get('/api/status', (_req, res) => res.json({
  status: 'active', clients: store.clients.filter(c => !c.revoked).length,
  jobs: store.jobs.filter(j => j.enabled).length, uptime: Math.floor(process.uptime())
}));

// Admin provisions a unique client token. The token is shown only once.
app.post('/api/admin/clients', adminOnly, async (req, res) => {
  const name = String(req.body?.name || 'X-BOT-MD installation').trim().slice(0, 80);
  const token = crypto.randomBytes(32).toString('base64url');
  const client = { id: id(), name, tokenHash: sha256(token), createdAt: Date.now(), revoked: false };
  store.clients.push(client);
  await persist();
  res.status(201).json({ id: client.id, name: client.name, token, warning: 'Save this token now. It cannot be retrieved later.' });
});
app.get('/api/admin/clients', adminOnly, (_req, res) => {
  res.json(store.clients.map(({ tokenHash, ...c }) => c));
});
app.delete('/api/admin/clients/:id', adminOnly, async (req, res) => {
  const c = store.clients.find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: 'Client not found' });
  c.revoked = true;
  store.jobs.filter(j => j.clientId === c.id).forEach(j => { j.enabled = false; });
  await persist();
  res.json({ success: true });
});

app.get('/api/jobs', clientOnly, (req, res) => {
  res.json(store.jobs.filter(j => j.clientId === req.client.id).map(j => ({ ...j })));
});
app.post('/api/jobs', clientOnly, async (req, res) => {
  const active = store.jobs.filter(j => j.clientId === req.client.id);
  if (active.length >= MAX_JOBS) return res.status(429).json({ error: `Maximum of ${MAX_JOBS} URLs per installation reached.` });
  let url;
  try { url = normalizeHealthUrl(req.body?.url); await assertPublicHost(url); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  const intervalMinutes = Number(req.body?.intervalMinutes || 1);
  if (!INTERVALS.has(intervalMinutes)) return res.status(400).json({ error: 'Interval must be 1 or 2 minutes.' });
  if (active.some(j => j.url === url)) return res.status(409).json({ error: 'This URL is already registered.' });
  const now = Date.now();
  const job = {
    id: id(), clientId: req.client.id, url, intervalMinutes, enabled: req.body?.enabled !== false,
    createdAt: now, lastRunAt: null, nextRunAt: now, lastStatus: null, lastOk: null, lastError: null
  };
  store.jobs.push(job);
  await persist();
  res.status(201).json(job);
});
app.patch('/api/jobs/:id', clientOnly, async (req, res) => {
  const job = store.jobs.find(j => j.id === req.params.id && j.clientId === req.client.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (typeof req.body?.enabled === 'boolean') {
    job.enabled = req.body.enabled;
    job.nextRunAt = job.enabled ? Date.now() : null;
  }
  if (req.body?.intervalMinutes !== undefined) {
    const n = Number(req.body.intervalMinutes);
    if (!INTERVALS.has(n)) return res.status(400).json({ error: 'Interval must be 1 or 2 minutes.' });
    job.intervalMinutes = n;
    if (job.enabled) job.nextRunAt = Date.now();
  }
  await persist();
  res.json(job);
});
app.delete('/api/jobs/:id', clientOnly, async (req, res) => {
  const index = store.jobs.findIndex(j => j.id === req.params.id && j.clientId === req.client.id);
  if (index < 0) return res.status(404).json({ error: 'Job not found' });
  store.jobs.splice(index, 1);
  await persist();
  res.json({ success: true });
});
app.get('/api/jobs/:id/history', clientOnly, (req, res) => {
  const job = store.jobs.find(j => j.id === req.params.id && j.clientId === req.client.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json({ jobId: job.id, lastRunAt: job.lastRunAt, lastStatus: job.lastStatus, lastOk: job.lastOk, lastError: job.lastError });
});

let ticking = false;
async function schedulerTick() {
  if (ticking) return;
  ticking = true;
  try {
    const now = Date.now();
    const due = store.jobs.filter(j => j.enabled && j.nextRunAt !== null && j.nextRunAt <= now);
    for (const job of due) {
      // Advance before network I/O so a slow endpoint cannot cause duplicate scheduling.
      job.nextRunAt = now + job.intervalMinutes * 60_000;
      job.lastRunAt = now;
      try {
        const result = await fetchHealth(job.url);
        job.lastStatus = result.status;
        job.lastOk = result.ok;
        job.lastError = result.error || null;
      } catch (err) {
        job.lastStatus = 0;
        job.lastOk = false;
        job.lastError = err.name === 'AbortError' ? 'Request timed out' : String(err.message || 'Request failed').slice(0, 200);
      }
      persist().catch(err => console.error('Store write failed:', err.message));
    }
  } finally { ticking = false; }
}
setInterval(() => schedulerTick().catch(err => console.error('Scheduler error:', err)), TICK_MS);
schedulerTick().catch(err => console.error('Initial scheduler error:', err));

app.use((err, _req, res, _next) => {
  console.error('Request error:', err.message);
  res.status(500).json({ error: 'Internal server error' });
});
app.listen(PORT, HOST, () => console.log(`X-BOT-MD Keep-Alive listening on ${HOST}:${PORT}`));

process.on('SIGTERM', async () => {
  try { await writeQueue; } finally { process.exit(0); }
});
