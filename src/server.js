'use strict';

const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { Client, Job, serializeClient, serializeJob } = require('./models');
const { sha256, safeEqual, normalizeHealthUrl, assertPublicHost, fetchHealth } = require('./security');
const { migrateLegacyStoreIfNeeded } = require('./migrate');

const INTERVALS = new Set([1, 2]);

function parsePositiveInt(value, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function readConfig(env = process.env) {
  return {
    port: parsePositiveInt(env.PORT, 3000, 1, 65535),
    host: env.HOST || '0.0.0.0',
    mongodbUri: (env.MONGODB_URI || env.DATABASE_URL || '').trim(),
    adminApiKey: env.ADMIN_API_KEY || '',
    maxJobs: parsePositiveInt(env.MAX_JOBS_PER_CLIENT, 10, 1, 1000),
    timeoutMs: parsePositiveInt(env.REQUEST_TIMEOUT_MS, 8000, 1000, 60000),
    tickMs: parsePositiveInt(env.SCHEDULER_TICK_MS, 5000, 1000, 300000),
    concurrency: parsePositiveInt(env.SCHEDULER_CONCURRENCY, 5, 1, 20),
    rateLimitMax: parsePositiveInt(env.RATE_LIMIT_MAX, 120, 0, 100000),
    rateLimitWindowMs: parsePositiveInt(env.RATE_LIMIT_WINDOW_MS, 60000, 1000, 3600000),
    legacyDataFile: env.DATA_FILE || './data/store.json'
  };
}

function validateConfig(config) {
  if (!config.adminApiKey || config.adminApiKey.length < 32) {
    return 'FATAL: Set ADMIN_API_KEY to a random secret of at least 32 characters.';
  }
  if (!config.mongodbUri) {
    return 'FATAL: Set MONGODB_URI (or DATABASE_URL) to a valid MongoDB connection string.';
  }
  return null;
}

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function createRateLimiter({ max, windowMs }) {
  if (!max || max <= 0) return (_req, _res, next) => next();
  const hits = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, windowMs);
  if (typeof cleanup.unref === 'function') cleanup.unref();

  return (req, res, next) => {
    const key = req.ip || 'unknown';
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    }
    next();
  };
}

function createApp(options = {}) {
  const adminApiKey = options.adminApiKey ?? (process.env.ADMIN_API_KEY || '');
  const maxJobs = parsePositiveInt(options.maxJobs ?? process.env.MAX_JOBS_PER_CLIENT, 10, 1, 1000);
  const rateLimitMax = options.rateLimitMax ?? parsePositiveInt(process.env.RATE_LIMIT_MAX, 120, 0, 100000);
  const rateLimitWindowMs = options.rateLimitWindowMs ?? parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60000, 1000, 3600000);
  const checkHost = options.assertPublicHostImpl ?? assertPublicHost;

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    next();
  });
  app.use('/api', createRateLimiter({ max: rateLimitMax, windowMs: rateLimitWindowMs }));
  app.use(express.json({ limit: '32kb' }));

  function adminOnly(req, res, next) {
    const supplied = req.get('x-admin-api-key') || '';
    if (!safeEqual(supplied, adminApiKey)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
  }

  const clientOnly = asyncHandler(async (req, res, next) => {
    const supplied = req.get('x-client-token') || '';
    if (!supplied) {
      return res.status(401).json({ error: 'Missing client token' });
    }
    const tokenHash = sha256(supplied);
    const client = await Client.findOne({ tokenHash, revoked: false }).lean();
    if (!client || !safeEqual(client.tokenHash, tokenHash) || client.revoked) {
      return res.status(401).json({ error: 'Invalid client token' });
    }
    req.client = serializeClient(client);
    next();
  });

  app.get('/health', (_req, res) => {
    const connected = mongoose.connection.readyState === 1;
    res.status(connected ? 200 : 503).json({
      status: connected ? 'healthy' : 'unhealthy',
      service: 'X-BOT-MD-KEEPALIVE',
      database: connected ? 'connected' : 'disconnected',
      timestamp: Date.now(),
      uptime: Math.floor(process.uptime())
    });
  });

  app.get('/', (_req, res) => {
    res.json({ service: 'X-BOT-MD-KEEPALIVE', status: 'active', version: '1.0.0' });
  });

  app.get(
    '/api/status',
    asyncHandler(async (_req, res) => {
      const [clients, jobs] = await Promise.all([
        Client.countDocuments({ revoked: false }),
        Job.countDocuments({ enabled: true })
      ]);
      res.json({
        status: 'active',
        clients,
        jobs,
        uptime: Math.floor(process.uptime())
      });
    })
  );

  // Admin provisions a unique client token. The token is shown only once.
  app.post(
    '/api/admin/clients',
    adminOnly,
    asyncHandler(async (req, res) => {
      const name = (String(req.body?.name ?? '').trim() || 'X-BOT-MD installation').slice(0, 80);
      const token = crypto.randomBytes(32).toString('base64url');
      const client = await Client.create({
        id: crypto.randomUUID(),
        name,
        tokenHash: sha256(token),
        createdAt: Date.now(),
        revoked: false
      });
      res.status(201).json({
        id: client.id,
        name: client.name,
        token,
        warning: 'Save this token now. It cannot be retrieved later.'
      });
    })
  );

  app.get(
    '/api/admin/clients',
    adminOnly,
    asyncHandler(async (_req, res) => {
      const clients = await Client.find({}, { _id: 0, __v: 0, tokenHash: 0 })
        .sort({ createdAt: 1 })
        .lean();
      res.json(clients.map(serializeClient));
    })
  );

  app.delete(
    '/api/admin/clients/:id',
    adminOnly,
    asyncHandler(async (req, res) => {
      const client = await Client.findOneAndUpdate(
        { id: req.params.id },
        { $set: { revoked: true } },
        { returnDocument: 'after' }
      ).lean();
      if (!client) {
        return res.status(404).json({ error: 'Client not found' });
      }
      await Job.updateMany({ clientId: client.id }, { $set: { enabled: false } });
      res.json({ success: true });
    })
  );

  app.get(
    '/api/jobs',
    clientOnly,
    asyncHandler(async (req, res) => {
      const jobs = await Job.find({ clientId: req.client.id }, { _id: 0, __v: 0 })
        .sort({ createdAt: 1 })
        .lean();
      res.json(jobs.map(serializeJob));
    })
  );

  app.post(
    '/api/jobs',
    clientOnly,
    asyncHandler(async (req, res) => {
      const existingCount = await Job.countDocuments({ clientId: req.client.id });
      if (existingCount >= maxJobs) {
        return res.status(429).json({ error: `Maximum of ${maxJobs} URLs per installation reached.` });
      }

      let url;
      try {
        url = normalizeHealthUrl(req.body?.url);
        await checkHost(url);
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }

      const rawInterval = req.body?.intervalMinutes;
      const intervalMinutes = rawInterval === undefined || rawInterval === null ? 1 : Number(rawInterval);
      if (!INTERVALS.has(intervalMinutes)) {
        return res.status(400).json({ error: 'Interval must be 1 or 2 minutes.' });
      }

      const duplicate = await Job.findOne({ clientId: req.client.id, url }).lean();
      if (duplicate) {
        return res.status(409).json({ error: 'This URL is already registered.' });
      }

      const now = Date.now();
      const enabled = req.body?.enabled !== false;
      try {
        const created = await Job.create({
          id: crypto.randomUUID(),
          clientId: req.client.id,
          url,
          intervalMinutes,
          enabled,
          createdAt: now,
          lastRunAt: null,
          nextRunAt: enabled ? now : null,
          lastStatus: null,
          lastOk: null,
          lastError: null
        });
        res.status(201).json(serializeJob(created));
      } catch (err) {
        if (err && err.code === 11000) {
          return res.status(409).json({ error: 'This URL is already registered.' });
        }
        throw err;
      }
    })
  );

  app.patch(
    '/api/jobs/:id',
    clientOnly,
    asyncHandler(async (req, res) => {
      let nextInterval;
      if (req.body?.intervalMinutes !== undefined) {
        nextInterval = Number(req.body.intervalMinutes);
        if (!INTERVALS.has(nextInterval)) {
          return res.status(400).json({ error: 'Interval must be 1 or 2 minutes.' });
        }
      }

      const existing = await Job.findOne({ id: req.params.id, clientId: req.client.id }).lean();
      if (!existing) {
        return res.status(404).json({ error: 'Job not found' });
      }

      const updates = {};
      let resultingEnabled = existing.enabled;

      if (typeof req.body?.enabled === 'boolean') {
        resultingEnabled = req.body.enabled;
        updates.enabled = resultingEnabled;
        updates.nextRunAt = resultingEnabled ? Date.now() : null;
      }
      if (nextInterval !== undefined) {
        updates.intervalMinutes = nextInterval;
        if (resultingEnabled) {
          updates.nextRunAt = Date.now();
        }
      }

      if (Object.keys(updates).length === 0) {
        return res.json(serializeJob(existing));
      }

      const updated = await Job.findOneAndUpdate(
        { id: req.params.id, clientId: req.client.id },
        { $set: updates },
        { returnDocument: 'after', projection: { _id: 0, __v: 0 } }
      ).lean();

      if (!updated) {
        return res.status(404).json({ error: 'Job not found' });
      }
      res.json(serializeJob(updated));
    })
  );

  app.delete(
    '/api/jobs/:id',
    clientOnly,
    asyncHandler(async (req, res) => {
      const deleted = await Job.findOneAndDelete({ id: req.params.id, clientId: req.client.id }).lean();
      if (!deleted) {
        return res.status(404).json({ error: 'Job not found' });
      }
      res.json({ success: true });
    })
  );

  app.get(
    '/api/jobs/:id/history',
    clientOnly,
    asyncHandler(async (req, res) => {
      const job = await Job.findOne(
        { id: req.params.id, clientId: req.client.id },
        { _id: 0, id: 1, lastRunAt: 1, lastStatus: 1, lastOk: 1, lastError: 1 }
      ).lean();
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }
      res.json({
        jobId: job.id,
        lastRunAt: job.lastRunAt,
        lastStatus: job.lastStatus,
        lastOk: job.lastOk,
        lastError: job.lastError
      });
    })
  );

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use((err, _req, res, _next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid JSON payload' });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Payload too large' });
    }
    console.error('Request error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

function createScheduler(options = {}) {
  const timeoutMs = parsePositiveInt(options.timeoutMs ?? process.env.REQUEST_TIMEOUT_MS, 8000, 1000, 60000);
  const concurrency = parsePositiveInt(options.concurrency ?? process.env.SCHEDULER_CONCURRENCY, 5, 1, 20);
  const fetchHealthFn = options.fetchHealthImpl ?? (url => fetchHealth(url, { timeoutMs }));
  let ticking = false;
  let stopped = false;
  let activePromise = null;

  async function processCandidate(candidate) {
    const runAt = Date.now();
    // Atomically claim and advance nextRunAt before network I/O to prevent duplicate executions.
    const claimed = await Job.findOneAndUpdate(
      {
        id: candidate.id,
        enabled: true,
        nextRunAt: { $ne: null, $lte: runAt },
        intervalMinutes: candidate.intervalMinutes
      },
      {
        $set: {
          lastRunAt: runAt,
          nextRunAt: runAt + candidate.intervalMinutes * 60_000
        }
      },
      { returnDocument: 'after' }
    ).lean();

    if (!claimed) return;

    let lastStatus = 0;
    let lastOk = false;
    let lastError = null;
    try {
      const result = await fetchHealthFn(claimed.url);
      lastStatus = result.status;
      lastOk = result.ok;
      lastError = result.error || null;
    } catch (err) {
      lastStatus = 0;
      lastOk = false;
      lastError =
        err.name === 'AbortError'
          ? 'Request timed out'
          : String(err.message || 'Request failed').slice(0, 200);
    }

    // Guard against concurrently disabled or deleted jobs before persisting run outcome.
    await Job.updateOne(
      { id: claimed.id, enabled: true },
      { $set: { lastStatus, lastOk, lastError } }
    );
  }

  async function runTick() {
    const now = Date.now();
    const due = await Job.find(
      { enabled: true, nextRunAt: { $ne: null, $lte: now } },
      { _id: 0, id: 1, intervalMinutes: 1 }
    )
      .sort({ nextRunAt: 1 })
      .limit(200)
      .lean();

    if (due.length === 0) return;

    let cursor = 0;
    const workerCount = Math.min(concurrency, due.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (!stopped && cursor < due.length) {
        const candidate = due[cursor++];
        try {
          await processCandidate(candidate);
        } catch (err) {
          console.error(`Scheduler job error (${candidate.id}):`, err.message);
        }
      }
    });
    await Promise.all(workers);
  }

  function tick() {
    if (ticking || stopped) return Promise.resolve();
    ticking = true;
    activePromise = runTick().finally(() => {
      ticking = false;
      activePromise = null;
    });
    return activePromise;
  }

  return {
    tick,
    stop() {
      stopped = true;
    },
    isRunning() {
      return ticking;
    },
    async waitForIdle() {
      if (activePromise) await activePromise.catch(() => {});
    }
  };
}

async function startServer(env = process.env) {
  const config = readConfig(env);
  const configError = validateConfig(config);
  if (configError) {
    console.error(configError);
    process.exit(1);
  }

  mongoose.connection.on('error', err => {
    console.error('MongoDB connection error:', err.message);
  });
  mongoose.connection.on('disconnected', () => {
    console.warn('MongoDB disconnected');
  });
  mongoose.connection.on('reconnected', () => {
    console.log('MongoDB reconnected');
  });

  try {
    await mongoose.connect(config.mongodbUri, {
      serverSelectionTimeoutMS: parsePositiveInt(env.MONGO_CONNECT_TIMEOUT_MS, 10000, 1000, 60000),
      socketTimeoutMS: 45000,
      maxPoolSize: 10
    });
    await Promise.all([Client.syncIndexes(), Job.syncIndexes()]);
  } catch (err) {
    console.error('FATAL: Could not connect to MongoDB:', err.message);
    process.exit(1);
  }

  await migrateLegacyStoreIfNeeded({ dataFilePath: config.legacyDataFile });

  const app = createApp({
    adminApiKey: config.adminApiKey,
    maxJobs: config.maxJobs,
    rateLimitMax: config.rateLimitMax,
    rateLimitWindowMs: config.rateLimitWindowMs
  });
  const scheduler = createScheduler({
    timeoutMs: config.timeoutMs,
    concurrency: config.concurrency
  });

  const server = await new Promise((resolve, reject) => {
    const s = app.listen(config.port, config.host, () => {
      console.log(`X-BOT-MD Keep-Alive listening on ${config.host}:${config.port}`);
      resolve(s);
    });
    s.on('error', reject);
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;

  const timer = setInterval(() => {
    scheduler.tick().catch(err => console.error('Scheduler error:', err.message));
  }, config.tickMs);
  scheduler.tick().catch(err => console.error('Initial scheduler error:', err.message));

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (signal) console.log(`Received ${signal}, shutting down gracefully...`);
    clearInterval(timer);
    scheduler.stop();
    let exitCode = 0;
    try {
      await new Promise(resolve => {
        server.close(() => resolve());
        if (typeof server.closeIdleConnections === 'function') {
          server.closeIdleConnections();
        }
      });
      await scheduler.waitForIdle();
      await mongoose.connection.close();
    } catch (err) {
      console.error('Error during shutdown:', err.message);
      exitCode = 1;
    } finally {
      process.exit(exitCode);
    }
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', reason => {
    console.error('Unhandled promise rejection:', reason);
  });
  process.on('uncaughtException', err => {
    console.error('Uncaught exception:', err);
    shutdown('uncaughtException');
  });

  return { app, server, scheduler, shutdown };
}

if (require.main === module) {
  startServer().catch(err => {
    console.error('FATAL: Startup failed:', err.message);
    process.exit(1);
  });
}

module.exports = {
  readConfig,
  validateConfig,
  createApp,
  createScheduler,
  startServer
};
