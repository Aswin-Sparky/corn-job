# X-BOT-MD Keep-Alive

A standalone centralized scheduler. Deploy this service once; X-BOT-MD dashboard installations register their health URLs through its API. Users do **not** run a cron worker themselves.

## Important deployment requirements

- Node.js 20+ (Node 22 recommended).
- Run exactly **one instance/replica** of this service. The included scheduler is intentionally single-instance; multiple replicas would duplicate pings.
- Configure persistent storage for `DATA_FILE`. Without persistent storage, client tokens and jobs can disappear on redeploy/restart.
- The scheduler itself must stay awake. A sleeping free instance cannot reliably wake other services. Confirm the host's free-tier/background-worker rules; keep-alive pings may not be permitted or may not prevent sleep.
- This project does not guarantee that Render/Koyeb/Railway will keep a free service awake. Provider policies and sleep behavior can change.

## Run locally

```bash
npm install
cp .env.example .env
# Set ADMIN_API_KEY to a random secret of 32+ characters
npm start
```

The app reads environment variables directly. For local use, export them in your shell or use your hosting provider's environment settings. No dotenv dependency is included.

## Deploy

Deploy as a Node.js web service or Docker service. Set:
- `ADMIN_API_KEY`: long random secret (keep private).
- `DATA_FILE`: path on a persistent disk/volume, e.g. `/var/data/store.json`.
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

- `GET /health` service health.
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
- This starter uses a JSON file as a simple persistent store and is intended for one scheduler instance. For high scale or multiple replicas, migrate jobs to PostgreSQL and use a distributed queue/leader election.
- Check your hosting provider's acceptable-use policy before using automated pings to influence sleep behavior.

## Limitations

This is a deployable starter project, not a high-availability monitoring platform. It executes due jobs sequentially, so very large job counts or slow endpoints can delay later checks. For larger deployments, add bounded concurrency, per-tenant quotas, metrics, audit logs, durable database storage, and a distributed scheduler.
