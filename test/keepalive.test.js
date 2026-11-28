'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');

const { Client, Job } = require('../src/models');
const { normalizeHealthUrl, assertPublicHost, fetchHealth } = require('../src/security');
const { migrateLegacyStoreIfNeeded } = require('../src/migrate');
const { createApp, createScheduler, readConfig } = require('../src/server');

const ADMIN_KEY = 'a'.repeat(32);
const SERVER_ENTRY = path.resolve(__dirname, '../src/server.js');

function closeHttpServer(srv) {
  return new Promise(resolve => {
    if (!srv) return resolve();
    srv.close(() => resolve());
    if (typeof srv.closeAllConnections === 'function') {
      srv.closeAllConnections();
    }
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForPort(port, host = '127.0.0.1', timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await new Promise((resolve, reject) => {
        const sock = net.connect(port, host, () => {
          sock.destroy();
          resolve();
        });
        sock.on('error', reject);
      });
      return;
    } catch {
      await new Promise(r => setTimeout(r, 100));
    }
  }
  throw new Error(`Timed out waiting for ${host}:${port}`);
}

async function waitForHealth(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return await res.json();
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/health`);
}

function runServerUntilExit(envOverrides, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      env: { ...process.env, ...envOverrides },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Process did not exit within ${timeoutMs}ms\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, timeoutMs);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

async function startServerProcess(envOverrides) {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      ADMIN_API_KEY: ADMIN_KEY,
      SCHEDULER_TICK_MS: '60000',
      ...envOverrides
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });

  await waitForHealth(baseUrl);

  return {
    baseUrl,
    port,
    child,
    getLogs: () => ({ stdout, stderr }),
    stop: () =>
      new Promise((resolve, reject) => {
        if (child.exitCode !== null) return resolve({ code: child.exitCode, signal: child.signalCode });
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('Server did not exit cleanly on SIGTERM'));
        }, 5000);
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
        child.kill('SIGTERM');
      })
  };
}

describe('X-BOT-MD Keep-Alive MongoDB Migration Suite', () => {
  let mongodProc;
  let mongoPort;
  let mongoDbDir;
  let mongoUri;

  before(async () => {
    mongoPort = await getFreePort();
    mongoDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keepalive-mongo-'));
    mongodProc = spawn('mongod', [
      '--dbpath', mongoDbDir,
      '--port', String(mongoPort),
      '--bind_ip', '127.0.0.1',
      '--quiet'
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    await waitForPort(mongoPort, '127.0.0.1', 20000);
    mongoUri = `mongodb://127.0.0.1:${mongoPort}/keepalive_test`;
    await mongoose.connect(mongoUri);
    await Promise.all([Client.syncIndexes(), Job.syncIndexes()]);
  });

  after(async () => {
    await mongoose.connection.close().catch(() => {});
    if (mongodProc && mongodProc.exitCode === null) {
      await new Promise(resolve => {
        const timer = setTimeout(() => {
          mongodProc.kill('SIGKILL');
          resolve();
        }, 5000);
        mongodProc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        mongodProc.kill('SIGTERM');
      });
    }
    if (mongoDbDir) {
      fs.rmSync(mongoDbDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    await Promise.all([Client.deleteMany({}), Job.deleteMany({})]);
  });

  describe('1. Startup validation & MongoDB connection', () => {
    it('fails fast with exit code 1 when MONGODB_URI and DATABASE_URL are missing', async () => {
      const res = await runServerUntilExit({
        ADMIN_API_KEY: ADMIN_KEY,
        MONGODB_URI: '',
        DATABASE_URL: ''
      });
      assert.equal(res.code, 1);
      assert.match(res.stderr, /MONGODB_URI/);
    });

    it('fails fast with exit code 1 when ADMIN_API_KEY is shorter than 32 chars', async () => {
      const res = await runServerUntilExit({
        ADMIN_API_KEY: 'short-key',
        MONGODB_URI: mongoUri
      });
      assert.equal(res.code, 1);
      assert.match(res.stderr, /ADMIN_API_KEY/);
    });

    it('fails fast with exit code 1 when MongoDB cannot connect', async () => {
      const deadPort = await getFreePort();
      const res = await runServerUntilExit({
        ADMIN_API_KEY: ADMIN_KEY,
        MONGODB_URI: `mongodb://127.0.0.1:${deadPort}/keepalive_test`,
        MONGO_CONNECT_TIMEOUT_MS: '1000'
      }, 10000);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /Could not connect to MongoDB/);
    });

    it('starts cleanly using DATABASE_URL fallback and closes cleanly on SIGTERM', async () => {
      const proc = await startServerProcess({
        MONGODB_URI: '',
        DATABASE_URL: mongoUri
      });
      try {
        const healthRes = await fetch(`${proc.baseUrl}/health`);
        assert.equal(healthRes.status, 200);
        const health = await healthRes.json();
        assert.equal(health.status, 'healthy');
        assert.equal(health.service, 'X-BOT-MD-KEEPALIVE');
        assert.equal(health.database, 'connected');
        assert.equal(typeof health.timestamp, 'number');
        assert.equal(typeof health.uptime, 'number');

        const rootRes = await fetch(`${proc.baseUrl}/`);
        assert.deepEqual(await rootRes.json(), {
          service: 'X-BOT-MD-KEEPALIVE',
          status: 'active',
          version: '1.0.0'
        });
      } finally {
        const exitInfo = await proc.stop();
        assert.equal(exitInfo.code, 0);
      }
    });
  });

  describe('2. Admin client provisioning, listing, revoking, and auth checks', () => {
    let appServer;
    let baseUrl;

    beforeEach(async () => {
      const app = createApp({
        adminApiKey: ADMIN_KEY,
        maxJobs: 3,
        assertPublicHostImpl: async url => {
          // Allow public host checks in general; keep real assertPublicHost behavior for SSRF tests
          return assertPublicHost(url, async host => [{ address: '93.184.216.34', family: 4 }]);
        }
      });
      appServer = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      baseUrl = `http://127.0.0.1:${appServer.address().port}`;
    });

    afterEach(async () => {
      await closeHttpServer(appServer);
      appServer = null;
    });

    it('rejects missing or mismatched admin API key via timingSafeEqual', async () => {
      const noKey = await fetch(`${baseUrl}/api/admin/clients`);
      assert.equal(noKey.status, 401);

      const wrongLen = await fetch(`${baseUrl}/api/admin/clients`, {
        headers: { 'x-admin-api-key': 'short' }
      });
      assert.equal(wrongLen.status, 401);

      const wrongSameLen = await fetch(`${baseUrl}/api/admin/clients`, {
        headers: { 'x-admin-api-key': 'b'.repeat(32) }
      });
      assert.equal(wrongSameLen.status, 401);
    });

    it('provisions, lists without internal fields or tokenHash, and revokes client + disables jobs', async () => {
      const createRes = await fetch(`${baseUrl}/api/admin/clients`, {
        method: 'POST',
        headers: {
          'x-admin-api-key': ADMIN_KEY,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ name: 'Bot Alpha' })
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.ok(created.id);
      assert.equal(created.name, 'Bot Alpha');
      assert.ok(created.token);
      assert.match(created.warning, /Save this token/);

      const listRes = await fetch(`${baseUrl}/api/admin/clients`, {
        headers: { 'x-admin-api-key': ADMIN_KEY }
      });
      assert.equal(listRes.status, 200);
      const clients = await listRes.json();
      assert.equal(clients.length, 1);
      assert.equal(clients[0].id, created.id);
      assert.equal(clients[0].name, 'Bot Alpha');
      assert.equal(clients[0].revoked, false);
      assert.equal(clients[0].tokenHash, undefined);
      assert.equal(clients[0]._id, undefined);
      assert.equal(clients[0].__v, undefined);

      // Client adds a job
      const jobRes = await fetch(`${baseUrl}/api/jobs`, {
        method: 'POST',
        headers: {
          'x-client-token': created.token,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ url: 'https://bot-alpha.example.com', intervalMinutes: 1 })
      });
      assert.equal(jobRes.status, 201);
      const job = await jobRes.json();
      assert.equal(job.enabled, true);

      // Status reflects 1 active client and 1 enabled job
      const statusBefore = await (await fetch(`${baseUrl}/api/status`)).json();
      assert.equal(statusBefore.clients, 1);
      assert.equal(statusBefore.jobs, 1);

      // Revoke client
      const delRes = await fetch(`${baseUrl}/api/admin/clients/${created.id}`, {
        method: 'DELETE',
        headers: { 'x-admin-api-key': ADMIN_KEY }
      });
      assert.equal(delRes.status, 200);
      assert.deepEqual(await delRes.json(), { success: true });

      // Revoked client token is now rejected
      const jobsAfterRevoke = await fetch(`${baseUrl}/api/jobs`, {
        headers: { 'x-client-token': created.token }
      });
      assert.equal(jobsAfterRevoke.status, 401);

      // All client jobs are disabled in MongoDB
      const dbJob = await Job.findOne({ id: job.id }).lean();
      assert.equal(dbJob.enabled, false);

      const statusAfter = await (await fetch(`${baseUrl}/api/status`)).json();
      assert.equal(statusAfter.clients, 0);
      assert.equal(statusAfter.jobs, 0);

      // Revoking unknown client returns 404
      const missingRes = await fetch(`${baseUrl}/api/admin/clients/does-not-exist`, {
        method: 'DELETE',
        headers: { 'x-admin-api-key': ADMIN_KEY }
      });
      assert.equal(missingRes.status, 404);
    });
  });

  describe('3. Job creation, normalization, duplicate rejection, limits, and SSRF checks', () => {
    let appServer;
    let baseUrl;
    let clientToken;

    beforeEach(async () => {
      const app = createApp({
        adminApiKey: ADMIN_KEY,
        maxJobs: 2,
        assertPublicHostImpl: url =>
          assertPublicHost(url, async host => {
            if (host === 'rebind.example.com') return [{ address: '127.0.0.1', family: 4 }];
            return [{ address: '93.184.216.34', family: 4 }];
          })
      });
      appServer = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      baseUrl = `http://127.0.0.1:${appServer.address().port}`;

      const res = await fetch(`${baseUrl}/api/admin/clients`, {
        method: 'POST',
        headers: { 'x-admin-api-key': ADMIN_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Job Client' })
      });
      clientToken = (await res.json()).token;
    });

    afterEach(async () => {
      await closeHttpServer(appServer);
      appServer = null;
    });

    it('normalizes /health without duplicating it, validates intervals, rejects 409 duplicates, and enforces MAX_JOBS_PER_CLIENT', async () => {
      assert.equal(normalizeHealthUrl('https://example.com'), 'https://example.com/health');
      assert.equal(normalizeHealthUrl('https://example.com/'), 'https://example.com/health');
      assert.equal(normalizeHealthUrl('https://example.com/health'), 'https://example.com/health');
      assert.equal(normalizeHealthUrl('https://example.com/health/'), 'https://example.com/health');
      assert.equal(normalizeHealthUrl('https://example.com/api/v1'), 'https://example.com/api/v1/health');
      assert.equal(normalizeHealthUrl('https://example.com/api/v1/health'), 'https://example.com/api/v1/health');

      // 1-minute job
      const r1 = await fetch(`${baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'x-client-token': clientToken, 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://app1.example.com/', intervalMinutes: 1 })
      });
      assert.equal(r1.status, 201);
      const j1 = await r1.json();
      assert.equal(j1.url, 'https://app1.example.com/health');
      assert.equal(j1.intervalMinutes, 1);
      assert.equal(j1._id, undefined);
      assert.equal(j1.__v, undefined);

      // Duplicate with explicit /health returns 409
      const dup = await fetch(`${baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'x-client-token': clientToken, 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://app1.example.com/health', intervalMinutes: 2 })
      });
      assert.equal(dup.status, 409);

      // Invalid interval returns 400
      const badInt = await fetch(`${baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'x-client-token': clientToken, 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://app2.example.com', intervalMinutes: 5 })
      });
      assert.equal(badInt.status, 400);

      // Second job (2-minute interval) succeeds
      const r2 = await fetch(`${baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'x-client-token': clientToken, 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://app2.example.com/health', intervalMinutes: 2 })
      });
      assert.equal(r2.status, 201);
      assert.equal((await r2.json()).intervalMinutes, 2);

      // Third job exceeds MAX_JOBS_PER_CLIENT=2 -> 429
      const r3 = await fetch(`${baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'x-client-token': clientToken, 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://app3.example.com', intervalMinutes: 1 })
      });
      assert.equal(r3.status, 429);
    });

    it('rejects SSRF targets (localhost, private IPv4/IPv6, DNS rebinding, and private redirect targets)', async () => {
      const ssrfUrls = [
        'http://localhost:3000',
        'http://sub.localhost',
        'http://mybox.local',
        'http://127.0.0.1:8080',
        'http://10.0.0.1',
        'http://172.16.5.4',
        'http://192.168.1.10',
        'http://169.254.169.254/latest/meta-data',
        'http://[::1]:3000',
        'http://[fc00::1]',
        'http://[fe80::1]',
        'https://rebind.example.com'
      ];

      for (const badUrl of ssrfUrls) {
        const res = await fetch(`${baseUrl}/api/jobs`, {
          method: 'POST',
          headers: { 'x-client-token': clientToken, 'content-type': 'application/json' },
          body: JSON.stringify({ url: badUrl, intervalMinutes: 1 })
        });
        assert.equal(res.status, 400, `Expected 400 SSRF rejection for ${badUrl}`);
      }

      // Redirect destination SSRF validation inside fetchHealth
      await assert.rejects(
        () =>
          fetchHealth('https://public.example.com/health', {
            assertPublicHostImpl: url =>
              assertPublicHost(url, async () => [{ address: '93.184.216.34', family: 4 }]),
            fetchImpl: async () => ({
              status: 302,
              ok: false,
              headers: new Headers({ location: 'http://127.0.0.1/secret' }),
              body: { cancel: async () => {} }
            })
          }),
        /Private or reserved IP/
      );
    });
  });

  describe('4. Job updates, deletion, history, and client token isolation', () => {
    let appServer;
    let baseUrl;
    let tokenA;
    let tokenB;

    beforeEach(async () => {
      const app = createApp({
        adminApiKey: ADMIN_KEY,
        maxJobs: 5,
        assertPublicHostImpl: async () => {}
      });
      appServer = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      baseUrl = `http://127.0.0.1:${appServer.address().port}`;

      const resA = await fetch(`${baseUrl}/api/admin/clients`, {
        method: 'POST',
        headers: { 'x-admin-api-key': ADMIN_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Client A' })
      });
      tokenA = (await resA.json()).token;

      const resB = await fetch(`${baseUrl}/api/admin/clients`, {
        method: 'POST',
        headers: { 'x-admin-api-key': ADMIN_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Client B' })
      });
      tokenB = (await resB.json()).token;
    });

    afterEach(async () => {
      await closeHttpServer(appServer);
      appServer = null;
    });

    it('updates enabled/intervalMinutes, reads history, deletes job, and isolates clients', async () => {
      const createRes = await fetch(`${baseUrl}/api/jobs`, {
        method: 'POST',
        headers: { 'x-client-token': tokenA, 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://service-a.example.com', intervalMinutes: 1 })
      });
      const jobA = await createRes.json();

      // Client B cannot see, patch, read history, or delete Client A's job
      const listB = await (await fetch(`${baseUrl}/api/jobs`, { headers: { 'x-client-token': tokenB } })).json();
      assert.equal(listB.length, 0);

      assert.equal(
        (await fetch(`${baseUrl}/api/jobs/${jobA.id}`, {
          method: 'PATCH',
          headers: { 'x-client-token': tokenB, 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: false })
        })).status,
        404
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/jobs/${jobA.id}/history`, {
          headers: { 'x-client-token': tokenB }
        })).status,
        404
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/jobs/${jobA.id}`, {
          method: 'DELETE',
          headers: { 'x-client-token': tokenB }
        })).status,
        404
      );

      // Client A disables job
      const disableRes = await fetch(`${baseUrl}/api/jobs/${jobA.id}`, {
        method: 'PATCH',
        headers: { 'x-client-token': tokenA, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false })
      });
      assert.equal(disableRes.status, 200);
      const disabled = await disableRes.json();
      assert.equal(disabled.enabled, false);
      assert.equal(disabled.nextRunAt, null);

      // Client A re-enables and switches to 2 minutes
      const enableRes = await fetch(`${baseUrl}/api/jobs/${jobA.id}`, {
        method: 'PATCH',
        headers: { 'x-client-token': tokenA, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, intervalMinutes: 2 })
      });
      assert.equal(enableRes.status, 200);
      const enabled = await enableRes.json();
      assert.equal(enabled.enabled, true);
      assert.equal(enabled.intervalMinutes, 2);
      assert.equal(typeof enabled.nextRunAt, 'number');

      // History endpoint returns expected shape
      const histRes = await fetch(`${baseUrl}/api/jobs/${jobA.id}/history`, {
        headers: { 'x-client-token': tokenA }
      });
      assert.equal(histRes.status, 200);
      assert.deepEqual(await histRes.json(), {
        jobId: jobA.id,
        lastRunAt: null,
        lastStatus: null,
        lastOk: null,
        lastError: null
      });

      // Client A deletes job
      const delRes = await fetch(`${baseUrl}/api/jobs/${jobA.id}`, {
        method: 'DELETE',
        headers: { 'x-client-token': tokenA }
      });
      assert.equal(delRes.status, 200);
      assert.deepEqual(await delRes.json(), { success: true });

      const listAfter = await (await fetch(`${baseUrl}/api/jobs`, { headers: { 'x-client-token': tokenA } })).json();
      assert.equal(listAfter.length, 0);
    });
  });

  describe('5. Scheduler tick execution, atomic nextRunAt advance, and concurrency safety', () => {
    it('advances nextRunAt atomically before fetchHealth and prevents duplicate execution across concurrent schedulers', async () => {
      const now = Date.now();
      await Job.create({
        id: 'job-due-1',
        clientId: 'client-1',
        url: 'https://target.example.com/health',
        intervalMinutes: 2,
        enabled: true,
        createdAt: now - 10000,
        lastRunAt: null,
        nextRunAt: now - 1000,
        lastStatus: null,
        lastOk: null,
        lastError: null
      });

      let calls = 0;
      let observedNextRunAtInDbDuringFetch = null;
      let notifyFetchStarted;
      const fetchStarted = new Promise(r => { notifyFetchStarted = r; });
      let releaseFetch;
      const fetchGate = new Promise(r => { releaseFetch = r; });

      const s1 = createScheduler({
        fetchHealthImpl: async () => {
          calls++;
          const inFlightDoc = await Job.findOne({ id: 'job-due-1' }).lean();
          observedNextRunAtInDbDuringFetch = inFlightDoc.nextRunAt;
          notifyFetchStarted();
          await fetchGate;
          return { status: 200, ok: true };
        }
      });

      const s2 = createScheduler({
        fetchHealthImpl: async () => {
          calls++;
          return { status: 200, ok: true };
        }
      });

      const p1 = s1.tick();
      await fetchStarted;
      await s2.tick();
      releaseFetch();
      await p1;

      assert.equal(calls, 1, 'Job must execute exactly once across concurrent schedulers');
      assert.ok(
        observedNextRunAtInDbDuringFetch >= now + 110_000,
        'nextRunAt must be advanced in MongoDB before outbound fetchHealth runs'
      );

      const finalDoc = await Job.findOne({ id: 'job-due-1' }).lean();
      assert.equal(finalDoc.lastStatus, 200);
      assert.equal(finalDoc.lastOk, true);
      assert.equal(finalDoc.lastError, null);
      assert.equal(typeof finalDoc.lastRunAt, 'number');
    });

    it('guards against concurrently disabled or deleted jobs after fetchHealth resolves', async () => {
      const now = Date.now();
      await Job.create([
        {
          id: 'job-disabled-midflight',
          clientId: 'client-1',
          url: 'https://disabled.example.com/health',
          intervalMinutes: 1,
          enabled: true,
          createdAt: now - 1000,
          nextRunAt: now - 100
        },
        {
          id: 'job-deleted-midflight',
          clientId: 'client-1',
          url: 'https://deleted.example.com/health',
          intervalMinutes: 1,
          enabled: true,
          createdAt: now - 1000,
          nextRunAt: now - 50
        }
      ]);

      const scheduler = createScheduler({
        fetchHealthImpl: async url => {
          if (url.includes('disabled')) {
            await Job.updateOne({ id: 'job-disabled-midflight' }, { $set: { enabled: false, nextRunAt: null } });
          } else {
            await Job.deleteOne({ id: 'job-deleted-midflight' });
          }
          return { status: 200, ok: true };
        }
      });

      await scheduler.tick();

      const disabledDoc = await Job.findOne({ id: 'job-disabled-midflight' }).lean();
      assert.equal(disabledDoc.enabled, false);
      assert.equal(disabledDoc.lastStatus, null);

      const deletedDoc = await Job.findOne({ id: 'job-deleted-midflight' }).lean();
      assert.equal(deletedDoc, null);
    });
  });

  describe('6. Persistence across simulated service restart & legacy migration helper', () => {
    it('preserves clients, tokens, and jobs across server process restart', async () => {
      const proc1 = await startServerProcess({ MONGODB_URI: mongoUri });
      let clientToken;
      let jobId;

      try {
        const cRes = await fetch(`${proc1.baseUrl}/api/admin/clients`, {
          method: 'POST',
          headers: { 'x-admin-api-key': ADMIN_KEY, 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Persistent Bot' })
        });
        assert.equal(cRes.status, 201);
        clientToken = (await cRes.json()).token;

        const jRes = await fetch(`${proc1.baseUrl}/api/jobs`, {
          method: 'POST',
          headers: { 'x-client-token': clientToken, 'content-type': 'application/json' },
          body: JSON.stringify({ url: 'https://example.com', intervalMinutes: 2 })
        });
        assert.equal(jRes.status, 201);
        jobId = (await jRes.json()).id;
      } finally {
        const exit1 = await proc1.stop();
        assert.equal(exit1.code, 0);
      }

      // Start fresh service process connected to the same MongoDB
      const proc2 = await startServerProcess({ MONGODB_URI: mongoUri });
      try {
        const jobsRes = await fetch(`${proc2.baseUrl}/api/jobs`, {
          headers: { 'x-client-token': clientToken }
        });
        assert.equal(jobsRes.status, 200);
        const jobs = await jobsRes.json();
        assert.equal(jobs.length, 1);
        assert.equal(jobs[0].id, jobId);
        assert.equal(jobs[0].url, 'https://example.com/health');
        assert.equal(jobs[0].intervalMinutes, 2);

        const adminList = await (await fetch(`${proc2.baseUrl}/api/admin/clients`, {
          headers: { 'x-admin-api-key': ADMIN_KEY }
        })).json();
        assert.equal(adminList.length, 1);
        assert.equal(adminList[0].name, 'Persistent Bot');
      } finally {
        const exit2 = await proc2.stop();
        assert.equal(exit2.code, 0);
      }
    });

    it('imports legacy store.json once when MongoDB is empty and skips when non-empty', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-store-'));
      const legacyFile = path.join(tmpDir, 'store.json');
      try {
        fs.writeFileSync(
          legacyFile,
          JSON.stringify({
            clients: [
              {
                id: 'legacy-client-1',
                name: 'Legacy Bot',
                tokenHash: 'f'.repeat(64),
                createdAt: 1700000000000,
                revoked: false
              }
            ],
            jobs: [
              {
                id: 'legacy-job-1',
                clientId: 'legacy-client-1',
                url: 'https://legacy.example.com/health',
                intervalMinutes: 1,
                enabled: true,
                createdAt: 1700000001000,
                lastRunAt: null,
                nextRunAt: 1700000001000,
                lastStatus: null,
                lastOk: null,
                lastError: null
              }
            ]
          })
        );

        const first = await migrateLegacyStoreIfNeeded({ dataFilePath: legacyFile, logger: { log() {}, warn() {} } });
        assert.deepEqual(first, { migrated: true, clients: 1, jobs: 1 });
        assert.equal(await Client.countDocuments(), 1);
        assert.equal(await Job.countDocuments(), 1);

        const second = await migrateLegacyStoreIfNeeded({ dataFilePath: legacyFile, logger: { log() {}, warn() {} } });
        assert.deepEqual(second, { migrated: false, reason: 'db_not_empty' });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('7. Health endpoint reflects mongoose readyState', () => {
    it('returns 503 unhealthy when mongoose readyState is disconnected', async () => {
      const app = createApp({ adminApiKey: ADMIN_KEY });
      const srv = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const port = srv.address().port;

      // Temporarily inspect via disconnecting and reconnecting
      await mongoose.connection.close();
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        assert.equal(res.status, 503);
        const body = await res.json();
        assert.equal(body.status, 'unhealthy');
        assert.equal(body.database, 'disconnected');
      } finally {
        await closeHttpServer(srv);
        await mongoose.connect(mongoUri);
      }
    });
  });

  describe('8. Production hardening: headers, error responses, rate limits, SSRF edge cases, and concurrency', () => {
    it('sets security headers, returns JSON 400/404/429 cleanly, and keeps /health exempt from rate limits', async () => {
      const app = createApp({ adminApiKey: ADMIN_KEY, rateLimitMax: 2, rateLimitWindowMs: 60000 });
      const srv = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const base = `http://127.0.0.1:${srv.address().port}`;
      try {
        const h1 = await fetch(`${base}/health`);
        assert.equal(h1.status, 200);
        assert.equal(h1.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(h1.headers.get('x-frame-options'), 'DENY');
        assert.equal(h1.headers.get('cache-control'), 'no-store');
        assert.equal(h1.headers.get('x-powered-by'), null);

        // Unknown route returns JSON 404
        const notFound = await fetch(`${base}/nonexistent`);
        assert.equal(notFound.status, 404);
        assert.deepEqual(await notFound.json(), { error: 'Not found' });

        // Malformed JSON returns 400 (counts as 1st /api hit)
        const badJson = await fetch(`${base}/api/admin/clients`, {
          method: 'POST',
          headers: { 'x-admin-api-key': ADMIN_KEY, 'content-type': 'application/json' },
          body: '{bad-json'
        });
        assert.equal(badJson.status, 400);
        assert.deepEqual(await badJson.json(), { error: 'Invalid JSON payload' });

        // 2nd /api hit succeeds
        const okStatus = await fetch(`${base}/api/status`);
        assert.equal(okStatus.status, 200);

        // 3rd /api hit exceeds rateLimitMax=2 -> 429
        const limited = await fetch(`${base}/api/status`);
        assert.equal(limited.status, 429);
        assert.ok(limited.headers.get('retry-after'));

        // /health stays responsive even when /api is rate-limited
        const h2 = await fetch(`${base}/health`);
        assert.equal(h2.status, 200);
      } finally {
        await closeHttpServer(srv);
      }
    });

    it('blocks hex-encoded IPv6-mapped IPv4 SSRF, trailing-dot localhost, and invalid numeric env fallbacks', async () => {
      await assert.rejects(() => assertPublicHost('http://[::ffff:7f00:1]/'), /Private or reserved IP/);
      await assert.rejects(() => assertPublicHost('http://[::ffff:a9fe:a9fe]/'), /Private or reserved IP/);
      await assert.rejects(() => assertPublicHost('http://localhost./'), /Local and internal hosts/);

      const cfg = readConfig({
        PORT: 'not-a-number',
        MAX_JOBS_PER_CLIENT: '-5',
        SCHEDULER_CONCURRENCY: '999'
      });
      assert.equal(cfg.port, 3000);
      assert.equal(cfg.maxJobs, 1);
      assert.equal(cfg.concurrency, 20);
    });

    it('runs due jobs with bounded concurrency without aborting remaining jobs on error', async () => {
      const now = Date.now();
      await Job.create([
        { id: 'c-1', clientId: 'cl', url: 'https://one.example.com/health', intervalMinutes: 1, enabled: true, createdAt: now, nextRunAt: now - 10 },
        { id: 'c-2', clientId: 'cl', url: 'https://two.example.com/health', intervalMinutes: 1, enabled: true, createdAt: now, nextRunAt: now - 10 },
        { id: 'c-3', clientId: 'cl', url: 'https://three.example.com/health', intervalMinutes: 1, enabled: true, createdAt: now, nextRunAt: now - 10 }
      ]);

      let active = 0;
      let maxActive = 0;
      const scheduler = createScheduler({
        concurrency: 2,
        fetchHealthImpl: async url => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise(r => setTimeout(r, 25));
          active--;
          if (url.includes('two')) throw new Error('Simulated failure');
          return { status: 200, ok: true };
        }
      });

      await scheduler.tick();
      assert.equal(maxActive, 2);

      const docs = await Job.find({}).sort({ id: 1 }).lean();
      assert.equal(docs[0].lastOk, true);
      assert.equal(docs[1].lastOk, false);
      assert.equal(docs[1].lastError, 'Simulated failure');
      assert.equal(docs[2].lastOk, true);
    });
  });
});
