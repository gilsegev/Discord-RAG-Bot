# Phase 9C.5 Scheduled Incremental Operations

## Safety state

The scheduler has two independent database locks:

- `schedule_enabled` controls recurring execution.
- `catchup_completed` proves that the Phase 9C.6 historical catch-up finished.

Both must be true before a scheduled attempt can plan or run. Phase 9C.5 is
deployed with both false. Do not enable either as part of Phase 9C.5.

Discord capture is never disabled. A permitted run uses the existing Phase
9C.4 coordinator to gate new retrievals only during its short maintenance
window.

## Inspect current state

```sql
SELECT * FROM rag_incremental_schedule_config;
SELECT * FROM rag_incremental_run_reports ORDER BY started_at DESC LIMIT 20;
SELECT * FROM rag_incremental_operator_alerts ORDER BY created_at DESC LIMIT 20;
SELECT * FROM rag_runtime_state;
```

The expected pre-9C.6 state is `schedule_enabled=false`,
`catchup_completed=false`, and runtime `serving`.

## Dry run

Call the `rag-incremental-schedule-phase-9c5` webhook with `mode=dry_run`.
Before Phase 9C.6 it returns `blocked` with `phase9c6_catchup_required`. After
catch-up it returns `ready` when chunks can be built or `no_work` when all
pending messages are legitimately deferred. Every dry run reports zero Qdrant
mutations. Repeating the same attempt ID is idempotent.

## Enabling after Phase 9C.6

Only after the 9C.6 acceptance evidence is recorded:

1. Set `catchup_completed=true`.
2. Confirm the cron, timezone, message/chunk limits, and time budgets.
   Keep `PHASE9C5_CRON` in n8n aligned with the recorded cron expression; the
   default for both is `0 3 * * *` (03:00 UTC). The scheduled controller sets
   its workflow timezone explicitly to `UTC`; do not rely on the n8n instance
   timezone.
3. Activate the secret-protected scheduled-run workflow. It has no cron trigger,
   but its production webhook must be registered before the controller can
   dispatch manual or scheduled execution.
4. Run one manual dry run and inspect its plan/report. A deferred-only plan is a
   normal `no_work` result, not a blocked or failed attempt.
5. Run one operator-approved manual execution through the scheduled controller.
6. If it completes with matching structural and regression results, set
   `schedule_enabled=true` and activate the scheduled controller.

Never bypass the `rag_incremental_schedule_config` locks or call the scheduled
runner directly.

## Failure handling

- Before maintenance: fix the reported guard or plan problem and create a new
  attempt. Qdrant and serving are unchanged.
- Drain timeout: `rag_cancel_incremental_drain` returns runtime to `serving`;
  inspect leases before retrying.
- After mutation: the scheduled runner calls the Phase 9C.4 rollback and exit
  path. Do not reopen manually until rollback is recorded complete.
- `review_needed` or runtime not `serving`: keep scheduling disabled, inspect
  the run report plus Phoenix trace, and escalate to an operator.

Alerts are durably queued in Postgres. When
`INCREMENTAL_ALERT_WEBHOOK_URL` is configured, the alert workflow delivers
them to the private operations destination and records delivery status.

## Gemini failure alerts

The same outbox and workflow deliver Gemini failure alerts to `#bot-ops`. The
alert codes are listed in `Alerting.md`. An alert looks like this:

```text
[CRITICAL] Gemini rate limited — 429 RESOURCE_EXHAUSTED: "…" · <hint> · txn <transaction id> · n8n exec <id>
```

### Look up a failed call

Copy the transaction id from the alert:

```sql
SELECT transaction_id, created_at, status, response_status, failure_reason,
       user_query, jsonb_pretty(generation_metadata) AS details
FROM rag_transactions
WHERE transaction_id = '<transaction id>';
```

`details` holds Google's status, code, message and raw response. Appendix A of
`Gemini failure handling design.md` explains the codes. To see the whole call,
open the n8n execution id from the alert in n8n.

To check whether an alert was delivered:

```sql
SELECT severity, alert_code, delivery_status, delivery_attempts, delivered_at, last_error
FROM rag_incremental_operator_alerts
WHERE dedupe_key = 'gemini:' || '<transaction id>';
```

Malformed answers (`gemini_output_integrity_failed`) are recorded but not
alerted. To find them, filter `rag_transactions` by that `failure_reason`.

### Credits and auto-reload

Google has no API for the credit balance, so the bot cannot warn before it runs
out. Check it in AI Studio under Billing.

- `gemini_credits_depleted`: add credits in AI Studio under Billing.
- `gemini_rate_limited`: read the message. It can be a rate limit, a quota or a
  spend cap. A cap is raised in AI Studio, not by adding credits.
- One-time setup: turn on auto-reload, or set a spend cap with a margin. Record
  the choice here: `__________`.

### Deploy the workflows

Deploy in this order: alerts, core, intake. The alert formatter must be live
before core queues Gemini alerts, and core must be live before intake uses its
new fields.

| Order | Workflow | File in `workflows/n8n/` |
|---|---|---|
| 1 | RAG Incremental Operator Alerts - Phase 9C.5 | `rag-incremental-operator-alerts-phase-9c5.json` |
| 2 | RAG Core Execution - Phase 8 | `rag-core-execution-phase-8.json` |
| 3 | RAG Intake + Routing - Phase 9 | `rag-intake-routing-phase-9.json` |

First, download the current version of all three from the n8n console and keep
the files outside the repo. They are the rollback copy. To roll back, restore
them in reverse order: intake, core, alerts.

Then use either path.

**With the script** (needs `.env.local`, see `n8n workflow sync.md`):

```bash
npm run n8n:push -- workflows/n8n/rag-incremental-operator-alerts-phase-9c5.json
npm run n8n:push -- workflows/n8n/rag-core-execution-phase-8.json
npm run n8n:push -- workflows/n8n/rag-intake-routing-phase-9.json
```

**In the n8n console:** open the existing workflow, clear its canvas, choose
Import from File, and save. Do not import into a new workflow. Intake calls core
by its workflow id, and a second intake workflow would compete for the same
webhook path.

After either path, check each workflow:

1. Every Postgres node has a valid credential, including the new alert-queue
   node in core.
2. In intake, the Execute RAG Core node still points to the core workflow.
3. The workflow is active and the new version is the published one. Saving alone
   may not publish it.

### Regression before and after

Run the 48-case regression twice before the deploy and twice after it, on the serving
collection, with Discord posting off:

| Run | Request | Must match before and after |
|---|---|---|
| Retrieval | `{"mode":"retrieval_only"}` | Same outcome and same selected chunks for every case |
| Full answer | `{"mode":"full_answer","allow_discord_post":false}` | No `workflow_failure`. Every case that changes between answered and refused is read by a person |

The nightly regression is retrieval-only and never calls Gemini, so it cannot show whether
this change affected answers. Gemini's wording varies between runs, so compare
outcomes, not text. Generated answers are in `rag_transactions.generated_answer`,
joined on `rag_regression_results.transaction_id`. Keep clear of the nightly run at 03:00 UTC.

### Run the failure drills

The drills send real requests to production. D1 to D4 each post a message in the
test channel, and D1 to D5 each send a real alert to `#bot-ops`. Tell the team
first.

```bash
railway run --service n8n node scripts/run-gemini-failure-drills.js --drill D1 --channel-id <test channel id> --confirm-production
```

Use `--drill all` to run D1 to D5 one after the other. `railway run` supplies the
secrets. Never pass a secret as an argument.

1. The script must report `PASS`. `INCONCLUSIVE` means Gemini was never called,
   so the drill proved nothing.
2. After the alert workflow has run (every 5 minutes), run the SQL that the
   script prints. Expect one alert per drill, `delivery_status = sent` and
   `key_leaked = false`.
3. In `#bot-ops`, check that each alert starts with `[DRILL Dx]` and that its
   ids open the right records.
4. In Phoenix, check that the Gemini span carries the reason and code.
5. D6: mention the bot in the test channel with a normal question. Expect a
   normal answer with citations.

The drills do not cover 402, 429 or 5xx responses. The first real one is also
the first test, so check its transaction and alert carefully.

## Search service failure alerts

The embedder, Qdrant and the reranker alert through the same outbox. The codes are listed in
`Alerting.md`:

```text
[CRITICAL] Reranker failed — no response ECONNREFUSED: "…" after 15 tries · <hint> · txn <transaction id> · n8n exec <id>
```

1. Open the service in Railway and check its status and logs. Restart it if it is stuck.
2. Mention the bot with a normal question to confirm that it recovered.
3. For the details, use the query under "Look up a failed call". `details` names the service,
   the status code, the error message and the number of tries.

Repeats are combined into one line every 5 minutes (`×7 since 2:02 PM`), with the latest
failure's ids. A regression run sends one per service. To list every failed question:

```sql
SELECT created_at, alert_code, alert_payload->>'transaction_id' AS transaction_id
FROM rag_incremental_operator_alerts
WHERE alert_code = '<alert code>' AND created_at > now() - interval '1 day'
ORDER BY created_at;
```

### Run the service drills

S1 (embedder), S2 (Qdrant) and S3 (reranker) each send one request to an address where nothing
listens. The services themselves are not touched. Each drill posts one message in the test
channel and sends a real `#bot-ops` alert, so tell the team first. S1 and S3 take about 45
seconds, because they are retried.

```bash
railway run --service n8n node scripts/run-gemini-failure-drills.js --drill services --channel-id <test channel id> --confirm-production
```

Check the results as for the Gemini drills: `PASS` from the script, one `sent` alert per drill
from the SQL it prints, `[DRILL S1]` to `[DRILL S3]` in `#bot-ops`, then a normal question.

The workflows deploy in the same order as before: alerts, core, intake.

## Production activation record

Production scheduling was enabled on August 12, 2026 with cron `0 3 * * *` and
workflow/database timezone `UTC`. Supervised run
`scheduled-phase9c5-prod-supervised-20260812-utc-r2-11215` passed baseline and
post-update regression plus structural verification, processed four messages
into two new Qdrant points, and returned runtime to `serving`. The final enabled
dry run `phase9c5-prod-final-enabled-validation-20260812` returned normal
`no_work` for 21 deferred messages with zero mutations.
