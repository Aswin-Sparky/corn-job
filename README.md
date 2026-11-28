# X-BOT-MD Keep-Alive

A standalone centralized scheduler. Deploy this service once; X-BOT-MD dashboard installations register their health URLs through its API. Users do **not** run a cron worker themselves.

## Important deployment requirements

- Node.js 20+ (Node 22 recommended).
- **MongoDB** database (e.g., MongoDB Atlas or self-hosted MongoDB) configured via `MONGODB_URI` (or fallback `DATABASE_URL`) using a dedicated database name such as `/keepalive`.
- Run **one instance/replica** of this service by default, though atomic `findOneAndUpdate` job claiming prevents duplicate executions across overlapping scheduler ticks.
- The scheduler itself must stay awake. A sleeping free instance cannot reliably wake other services. Confirm the host's free-tier/background-worker rules; keep-alive pings may not be permitted or may not prevent sleep.
- This project does not guarantee that Render/Koyeb/Railway will keep a free service awake. Provider policies and sleep behavior can change.

## Run locally

```bash
npm install
cp .env.example .env
# Set ADMIN_API_KEY to a random secret of 32+ characters
# Set MONGODB_URI (e.g. mongodb://localhost:27017/keepalive)
npm start
```

The app reads environment variables directly. For local use, export them in your shell or use your hosting provider's environment settings. No dotenv dependency is included.

### Environment variables

- `ADMIN_API_KEY` (required): random secret of at least 32 characters (e.g. `openssl rand -base64 32`).
- `MONGODB_URI` (required, or fallback `DATABASE_URL`): MongoDB connection string, e.g. `mongodb://localhost:27017/keepalive`. Startup fails fast if missing or unreachable.
- `PORT`: HTTP port (default `3000`).
- `HOST`: bind address (default `0.0.0.0`).
- `MAX_JOBS_PER_CLIENT`: per-installation URL limit (default `10`).
- `REQUEST_TIMEOUT_MS`: outbound health request timeout in ms (default `8000`).
- `SCHEDULER_TICK_MS`: scheduler polling interval in ms (default `5000`).
- `SCHEDULER_CONCURRENCY`: max concurrent health checks per tick (default `5`, range `1`–`20`).
- `RATE_LIMIT_MAX`: max `/api/*` requests per IP per minute (`RATE_LIMIT_WINDOW_MS`, default `120`; set `0` to disable).

### Migrating from legacy `store.json`

If you are upgrading from an older JSON-file deployment, the service includes a safe one-time startup migration helper: if a legacy `DATA_FILE` (default `./data/store.json`) exists on disk **and** both the `clients` and `jobs` MongoDB collections are empty, it imports the existing records into MongoDB once on startup without modifying the file. Otherwise it starts fresh on MongoDB.

## Deploy

Deploy as a Node.js web service or Docker service. Set:
- `ADMIN_API_KEY`: long random secret (keep private).
- `MONGODB_URI`: MongoDB connection string (keep private, use a dedicated database like `/keepalive`).
- `MAX_JOBS_PER_CLIENT`: per-installation URL limit (default 10).

Expose the service over HTTPS. Do not publish the admin key in frontend JavaScript or in a public repository.

## Provision an X-BOT-MD installation

Create one client token per bot installation. This is an administrator operation; keep the admin key on a trusted machine.

```bash
curl -X POST https://YOUR-SERVICE/api/admin/clients \
  -H "x-admin-api-key: YOUR_ADMIN_API_KEY" \
  -H "content-type: application/json" \
  -d '{"name":"Kriz X-BOT-MD"}'
```

Save the returned `token` securely. It is shown only once. Put it in the bot server's private environment/configuration, not in browser JavaScript. The dashboard backend uses it to call this service.

## Client API

All client endpoints require `x-client-token: CLIENT_TOKEN`.

### List jobs
`GET /api/jobs`

### Add URL
`POST /api/jobs`

```json
{"url":"https://example.koyeb.app","intervalMinutes":1}
```

The service normalizes this to `https://example.koyeb.app/health`. It also accepts a URL already ending in `/health`.

Allowed intervals: `1` or `2` minutes. Jobs are enabled by default.

### Enable / disable or change interval
`PATCH /api/jobs/JOB_ID`

```json
{"enabled":false}
```

or

```json
{"intervalMinutes":2}
```

### Delete
`DELETE /api/jobs/JOB_ID`

### Last result
`GET /api/jobs/JOB_ID/history`

## Admin API

- `POST /api/admin/clients` create a client token (token returned once).
- `GET /api/admin/clients` list clients (never returns tokens).
- `DELETE /api/admin/clients/CLIENT_ID` revoke a client and disable its jobs.

All admin endpoints require `x-admin-api-key`.

## Health endpoints

- `GET /health` service health and MongoDB connection state (`readyState`).
- `GET /api/status` aggregate status (no secrets).

Your monitored bot should expose `GET /health` returning a lightweight JSON response, for example:

```json
{"status":"healthy","timestamp":Date.now(),"uptime":Math.floor(process.uptime()),"database":"connected"}
```

Avoid doing expensive database queries on every health check.

## Security notes

- Use HTTPS.
- Keep both admin and client tokens secret.
- The service rejects localhost/private/reserved target addresses and validates redirect destinations.
- Do not expose admin routes through the dashboard.
- Add your own reverse-proxy/WAF and operational monitoring for production.
- Check your hosting provider's acceptable-use policy before using automated pings to influence sleep behavior.

## Limitations

This service executes due jobs in bounded concurrent batches (configured via `SCHEDULER_CONCURRENCY`) and uses atomic MongoDB updates to avoid duplicate execution. For multi-region high-availability deployments, add external monitoring, metrics, and audit logging.
