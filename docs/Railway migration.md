# Railway Migration

## Status

**Current production platform: Railway. Cutover is complete. Oracle is retired.**

This document began as the deployment, cutover, restore, and rollback runbook
for moving the production Discord RAG Bot from Oracle Cloud to Railway. The
cutover sections below are retained as historical recovery provenance, not as
instructions to use Oracle for routine production work.

The Railway project is `Discord-RAG-Bot` in `us-west2`. Production data
services are private. The only public application endpoints are:

- n8n: `https://n8n-production-951e.up.railway.app`
- Phoenix: `https://phoenix-production-1386.up.railway.app`

Exactly one production `discord-listener` must run, on Railway. Do not restart
the retired Oracle listener; two connected listeners can produce duplicate
responses.

For routine inspection and operations, link the Railway CLI from the repository
root:

```bash
railway login
railway link -p Discord-RAG-Bot -e production
railway status
railway service list
```

## Service Inventory

| Service | Version/source | Persistent path | Public |
|---|---|---|---|
| `postgres` | `postgres:16.14` | `/var/lib/postgresql/data` | No |
| `n8n` | `docker.n8n.io/n8nio/n8n:2.23.4` | State is in Postgres | Yes |
| `qdrant` | `qdrant/qdrant:v1.18.2` | `/qdrant/storage` | No |
| `phoenix` | `arizephoenix/phoenix:17.2.0` | State is in Postgres | Yes |
| `embedder` | `deploy/phase0/embedder` | `/models` | No |
| `reranker` | `deploy/phase0/reranker` | `/models` | No |
| `trace-emitter` | `deploy/phase0/trace-emitter` | None | No |
| `discord-listener` | `deploy/phase0/discord-listener` | None | No |

The detached n8n volume is intentionally unused. n8n workflow, credential,
user, and execution state is stored in the restored `n8n` Postgres database.

## Required Variable Names

Values are stored only in Railway. Never copy their values into Git.

- `postgres`: `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `PGDATA`
- `n8n`: database variables, `N8N_ENCRYPTION_KEY`, `GEMINI_API_KEY`,
  `DISCORD_BOT_TOKEN`, n8n host/editor/webhook variables,
  `N8N_WEBHOOK_SHARED_SECRET`, and the four internal runtime service URLs
- `phoenix`: `PHOENIX_SQL_DATABASE_URL`, authentication secrets, admin
  bootstrap password, secure-cookie and CSRF settings
- `trace-emitter`: `PHOENIX_OTLP_HTTP_ENDPOINT`, `PHOENIX_AUTH_TOKEN`
- `embedder` and `reranker`: model name/cache variables and
  `MODEL_MAX_CONCURRENCY=1`; native math/tokenizer thread counts are also `1`
- `discord-listener`: Discord token/guild/hash settings,
  `N8N_INTAKE_URL`, `N8N_FEEDBACK_URL`, and
  `N8N_WEBHOOK_SHARED_SECRET`

All internal URLs use `*.railway.internal`; do not expose Postgres, Qdrant,
the model services, or the trace emitter publicly.

## Historical Cutover: Initial Backup

Run on Oracle:

```bash
cd ~/Discord-RAG-Bot
bash scripts/migration/backup-oracle-for-railway.sh
```

The backup contains custom-format dumps for `n8n`, `phoenix`, and `ragbot`, a
Qdrant collection snapshot, repository/worktree recovery material, service
inventory, and Docker volume archives. `SHA256SUMS` uses relative paths and
must pass after the archive is copied off the server.

The backup contains production secrets and must not be committed or placed in
shared storage without encryption.

## Historical Cutover: Restore

Postgres restore is destructive to the three target databases. Keep Railway
`n8n`, `phoenix`, and `trace-emitter` stopped and the Railway listener
undeployed. Create a temporary Railway Postgres TCP proxy, then run on Oracle:

```bash
cd ~/Discord-RAG-Bot
bash scripts/migration/restore-postgres-to-railway.sh \
  /home/ubuntu/railway-migration-YYYYMMDDTHHMMSSZ \
  RAILWAY_PROXY_HOST \
  RAILWAY_PROXY_PORT
```

The script verifies all checksums and dump catalogs before dropping a target
database. Delete the temporary TCP proxy immediately afterward.

For Qdrant, create a temporary authenticated public endpoint only for the
restore window:

```bash
QDRANT_API_KEY='temporary-restore-key' \
bash scripts/migration/restore-qdrant-snapshot.sh \
  /path/to/railway-migration-YYYYMMDDTHHMMSSZ \
  https://temporary-qdrant-domain \
  tpm_unite_history
```

Remove the temporary domain and API key after the collection reports green.
The source and target must have matching point and indexed-vector counts.

Apply the Phase 9c.1 capture schema after every final Postgres restore:

```bash
psql "$RAGBOT_DATABASE_URL" -v ON_ERROR_STOP=1 \
  -f deploy/phase0/sql/07-phase9c1-incremental-capture-migration.sql
```

Phase 9c.1 currently provides durable message capture and pending-work
creation. It does **not** yet provide the nightly chunk-building worker.

## Workflow Deployment

Workflow JSON is deployed from Git to Railway n8n. The following transformation
commands remain relevant when their inputs change; Oracle reconciliation was a
one-time cutover step and must not be repeated:

```bash
node scripts/migration/configure-workflow-service-urls.js
node scripts/migration/configure-webhook-auth.js
npm run n8n:push -- workflows/n8n/rag-core-execution-phase-8.json
npm run n8n:push -- workflows/n8n/rag-intake-routing-phase-9.json
npm run n8n:push -- workflows/n8n/rag-regression-batch-runner-phase-8.json
npm run n8n:push -- workflows/n8n/rag-feedback-correlation-phase-10.json
```

The three public webhooks validate `X-RAG-Webhook-Secret` when
`N8N_WEBHOOK_SHARED_SECRET` is configured. The listener and regression client
send the same header. An unauthenticated request must stop at the first code
node and must not start retrieval, capture, or feedback work.

## Historical Cutover: Pre-Cutover Validation

1. Confirm every Railway dependency is running and the listener is not
   deployed.
2. Check n8n and Phoenix public `/healthz` endpoints.
3. Confirm Qdrant is green and source/target counts match.
4. Confirm restored n8n workflows and credentials load.
5. Run the targeted PII/safety and active/refusal smoke cases.
6. Run a full retrieval-only Oracle baseline and a full Railway regression
   from the same workflow definition and compare outcomes.
7. Review model logs for thread-creation errors, OOMs, and non-200 requests.

The Railway public edge can close a synchronous full-regression request after
60 seconds while n8n continues it. In that case, retrieve the completed
execution summary through the authenticated n8n API; do not treat the HTTP
timeout as a failed regression.

## Historical Cutover: Final Cutover

Use a short Discord maintenance window because the listener queue is
in-memory and the project does not yet have a Discord-history backfill tool.

1. Confirm every recent Oracle `Queued` message has a matching `Delivered`
   log entry.
2. Stop the Oracle listener first.
3. Wait for Oracle n8n running executions to reach zero.
4. Stop Oracle n8n, Phoenix, and trace-emitter to freeze database writers.
5. Create a new final backup, copy it off Oracle, and verify checksums.
6. Stop Railway n8n, Phoenix, and trace-emitter.
7. Restore the final Postgres dumps; reapply migration `07`.
8. Reconcile or restore Qdrant if final counts changed.
9. Start Railway dependencies, Phoenix, trace-emitter, and n8n.
10. Repeat health, count, workflow, and targeted regression checks.
11. Reconfirm the Oracle listener is stopped, then deploy exactly one Railway
    listener replica.
12. Require a Discord Gateway-ready log, send one direct mention, and confirm
    exactly one transaction and one response for its message ID.
13. Test one passive message and one supported reaction.

Keep the Oracle VM stopped but recoverable for 24–48 hours. Do not terminate
the VM or delete its boot volume until the Railway observation window passes.

## Historical Emergency Rollback

This procedure is retained only for disaster-recovery context. Oracle is not a
supported routine rollback target. Prefer restoring Railway backups into
Railway. Do not start an Oracle Discord listener without explicit maintainer
authorization and confirmation that the Railway listener is stopped.

1. Stop the Railway listener first and confirm it disconnected.
2. Back up Railway Postgres and record Discord message IDs handled since
   cutover.
3. Start Oracle dependencies and n8n.
4. Start the Oracle listener only after Railway remains stopped.
5. Reconcile messages processed after cutover; restoring the old Oracle
   database alone would lose that activity.

## Routine Operations

```bash
railway status
railway service list
railway logs --service n8n
railway logs --service discord-listener
railway logs --service embedder
railway logs --service reranker
railway logs --service trace-emitter
```

Railway health checks are deployment-readiness checks, not continuous
monitoring. Keep external uptime checks for n8n and Phoenix, create scheduled
Postgres/Qdrant exports, and monitor reranker memory and Railway spending.

### Reranker idle sleep

The production CrossEncoder reranker has Railway Serverless sleep enabled in
`deploy/phase0/reranker/railway.json`. The shared RAG core allows up to three
attempts, five seconds apart, when its private reranker HTTP request fails.
This handles the observed connection refusal during a cold wake; an exhausted
request still fails closed. Cold scoring added about 11 seconds in the two
verified real-query runs. See
`docs/regression-reports/reranker-idle-sleep-benchmark.md` for the test evidence.

The reranker and embedder handle one request at a time and limit how many can
wait: 6 for the reranker and 20 for the embedder, or `MODEL_MAX_WAITING` if set.
When the line is full they reply 503 at once, which n8n retries. Requests whose
caller has given up are skipped.

Railway sleeps a service that shows no outgoing traffic, and the reranker's
replies to n8n do not appear to count, so it can be put to sleep while busy.
Set `KEEP_AWAKE_URL` on the reranker to a public health address we own, such as
`https://<n8n public domain>/healthz`. After a reply is sent, the service calls
it in the background, at most once a minute. The calls stop when requests stop,
so idle sleep still works. Leave the variable unset to turn this off.

To check sleep without waking the service, inspect the Railway deployment's
`SLEEPING` status and read-only metrics. Do not probe `/health` while waiting.
Railway's raw memory chart can carry forward its last nonzero value during
sleep, so the chart alone does not establish sleeping RAM or billing. The
model cache volume remains allocated. If a cold call fails after the bounded
attempts, inspect the n8n CrossEncoder node output and reranker deployment
status before adjusting retry timing.
