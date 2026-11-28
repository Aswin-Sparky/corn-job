'use strict';

const fs = require('fs');
const path = require('path');
const { Client, Job } = require('./models');

/**
 * Safely imports records from a legacy JSON store file once on startup
 * if the file exists and both MongoDB collections are currently empty.
 * Never writes back to or deletes the legacy file.
 */
async function migrateLegacyStoreIfNeeded({ dataFilePath, logger = console } = {}) {
  if (!dataFilePath) return { migrated: false, reason: 'no_path' };

  const resolved = path.resolve(dataFilePath);
  if (!fs.existsSync(resolved)) {
    return { migrated: false, reason: 'no_file' };
  }

  const [existingClients, existingJobs] = await Promise.all([
    Client.countDocuments(),
    Job.countDocuments()
  ]);
  if (existingClients > 0 || existingJobs > 0) {
    return { migrated: false, reason: 'db_not_empty' };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    logger.warn(`Skipping legacy DATA_FILE migration (${resolved}): ${err.message}`);
    return { migrated: false, reason: 'invalid_json' };
  }

  if (!parsed || !Array.isArray(parsed.clients) || !Array.isArray(parsed.jobs)) {
    logger.warn(`Skipping legacy DATA_FILE migration (${resolved}): invalid store schema`);
    return { migrated: false, reason: 'invalid_schema' };
  }

  const clients = parsed.clients
    .filter(c => c && typeof c.id === 'string' && typeof c.tokenHash === 'string')
    .map(c => ({
      id: c.id,
      name: String(c.name || 'X-BOT-MD installation').trim().slice(0, 80) || 'X-BOT-MD installation',
      tokenHash: c.tokenHash,
      createdAt: Number(c.createdAt) || Date.now(),
      revoked: Boolean(c.revoked)
    }));

  const jobs = parsed.jobs
    .filter(
      j =>
        j &&
        typeof j.id === 'string' &&
        typeof j.clientId === 'string' &&
        typeof j.url === 'string' &&
        [1, 2].includes(Number(j.intervalMinutes))
    )
    .map(j => ({
      id: j.id,
      clientId: j.clientId,
      url: j.url,
      intervalMinutes: Number(j.intervalMinutes),
      enabled: j.enabled !== false,
      createdAt: Number(j.createdAt) || Date.now(),
      lastRunAt: j.lastRunAt ?? null,
      nextRunAt: j.nextRunAt ?? null,
      lastStatus: j.lastStatus ?? null,
      lastOk: j.lastOk ?? null,
      lastError: j.lastError ?? null
    }));

  let insertedClients = 0;
  let insertedJobs = 0;

  if (clients.length > 0) {
    try {
      const res = await Client.insertMany(clients, { ordered: false });
      insertedClients = res.length;
    } catch (err) {
      insertedClients = err.insertedDocs ? err.insertedDocs.length : 0;
      logger.warn(`Partial client migration from ${resolved}: ${err.message}`);
    }
  }

  if (jobs.length > 0) {
    try {
      const res = await Job.insertMany(jobs, { ordered: false });
      insertedJobs = res.length;
    } catch (err) {
      insertedJobs = err.insertedDocs ? err.insertedDocs.length : 0;
      logger.warn(`Partial job migration from ${resolved}: ${err.message}`);
    }
  }

  logger.log(`Migrated ${insertedClients} client(s) and ${insertedJobs} job(s) from ${resolved} into MongoDB.`);
  return { migrated: true, clients: insertedClients, jobs: insertedJobs };
}

module.exports = { migrateLegacyStoreIfNeeded };
