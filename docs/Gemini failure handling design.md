# Gemini Failure Handling — Design Proposal

**Status:** Draft for review · **Scope:** Launch readiness Phase 1, items 1–3 · **Approver:** CtrlAltDeliver (DRI)

Related: `docs/Launch readiness.md` (Phase 1), `docs/retrieval-context-prompt-contracts.md` §3.2 (refusal contract), `docs/Alerting.md` (routing and severities), `docs/Phase 9C.5 operator runbook.md` (alert outbox).

> **Note for the launch plan owner.** While scoping this design, two pieces were split out and added to the **Deferred (post-launch)** section of `docs/Launch readiness.md`:
> - **Aggregate repeated alerts:** count repeats of the same alert within 5–10 minutes instead of posting each one. This applies to every alert type.
> - **Retry transient Gemini failures:** 429, 5xx and timeouts.
>
> Neither gates beta. Both are non-MVP improvements. They're on your list so you can decide when, or whether, to take them on, including before other work if you prefer. Gil is happy to pick either of them up himself.

## 1. Goal

When the Gemini call fails, the bot must:

1. **Detect** it. Anything that isn't a clean success is a failure.
2. **Tell the user the truth.** A generation failure gets its own message, not the "not enough context" refusal.
3. **Tell the maintainers.** Post a short alert in `#bot-ops` that points to the full record.

Passive posting (Phase 2/3) must not be turned on until this is live.

## 2. What happens today

- `RAG Core Execution - Phase 8` → **Gemini Generation** (HTTP node, `neverError: true`, no retry) → **Build Gemini Result**.
- **Build Gemini Result** already sets `generation_failed`, `final_status = 'failed'` and a coarse `gemini_failure_reason`.
- **The bug is in intake.** In `RAG Intake + Routing - Phase 9`, **Post Answer?** checks only `final_status == 'answered'`. Its false branch goes to **Prepare Discord Refusal**, which always posts `refusal_text` (the CONTEXT string). A failed generation is therefore posted as "I don't have enough TPM Unite specific context…". The Nov 26 out-of-credits Meta question did exactly this.
- No alert is raised. The failure is visible only in Phoenix and in `rag_transactions`, if someone looks.

## 3. Approach: define success strictly, name a few failures, bucket the rest

We don't mirror Google's full list of error codes in our logic. Google adds codes and stop reasons over time, and the docs say unlisted errors fall back to a generic name. Instead:

1. **Success** is defined strictly (§3.1). Anything else is a failure.
2. **A short list of well-known failures** (§3.2) gets a name, because each needs a *different action* from the operator.
3. **Everything else** is `gemini_generation_failed`. It's handled exactly like a known failure (the user is told, an alert is raised), and Google's response is saved in full so a person can read what happened.

New Google codes need no code change: they land in the generic bucket with their raw values attached. Appendix A keeps Google's full list as a **reference for whoever reads an alert**, not as logic.

### 3.1 Success

Two checks, both required:

- **HTTP status 200**
- **a valid answer:** the response passes the existing output contract checks (the JSON contract parses with the required fields, and no drafting text leaked)

Nothing else is checked. A blocked prompt, or a cut-off or filtered response, has no valid answer, so it fails the second check on its own. Google's block and stop reasons are saved with the other raw fields (§3.3) to help a person read an alert. They never decide success or failure.

Over Jul–Dec 2026 in production, every response that passed the contract check was a good answer, and every broken output failed it.

The citation guard and model-refusal handling after that are unchanged. Those are CONTEXT refusals, not failures.

**Why this matters:** between Nov 5 and Nov 26, 180 Gemini calls failed in production and nobody was alerted. The status code wasn't saved, so we can't tell now which error it was.

### 3.2 Well-known failures

| Reason | Matches | Severity | Alert's action hint |
|---|---|---|---|
| `gemini_credits_depleted` | HTTP 402 | critical | Add credits in AI Studio → Billing |
| `gemini_rate_limited` | HTTP 429 | critical | Rate limit, quota or spend cap. Message says which |
| `gemini_auth_failed` | HTTP 401, 403 | critical | Key invalid, revoked or project restricted. Check `GEMINI_API_KEY` |
| `gemini_model_not_found` | HTTP 404 | critical | Model name retired or wrong. Fix `gemini_url` |
| `gemini_unavailable` | HTTP 5xx, 408, timeout, no response | critical | Gemini down or slow. Usually self-heals |
| `gemini_output_integrity_failed` | 200, answer text present, but the output contract fails | warning | Existing check, unchanged |
| **`gemini_generation_failed`** | **anything else**: other statuses, blocked prompts, other stop reasons, no candidates | critical | Read the code and message. Appendix A explains them |

**No retries.** Every failure is final on the first attempt, as it is today: classify it, tell the user, alert. Retrying transient failures (429, 5xx, timeouts) is a separate improvement, deferred in `docs/Launch readiness.md`. The alerts from this work will show how often those failures happen, which tells us whether retries are worth it.

The HTTP node gets an explicit 60 s timeout, so a hung call becomes `gemini_unavailable` instead of holding the execution lease.

### 3.3 What is captured for every failure

Gemini errors are structured, so the same few fields are captured every time:

| Field | Source | Example |
|---|---|---|
| `gemini_status_code` | HTTP status (0 if no response) | `429` |
| `gemini_error_code` | `error.status`, or `error.code` when it's a name | `RESOURCE_EXHAUSTED` |
| `gemini_error_message` | `error.message`, usually one or two sentences | `You exceeded your current quota…` |
| `gemini_block_reason` | `promptFeedback.blockReason` (200 responses) | `SAFETY` |
| `gemini_finish_reason` | `candidates[0].finishReason` (200 responses) | `MAX_TOKENS` |
| `gemini_raw_response` | the whole body, including `error.details`, up to 8 KB | — |

The classifier reads both error-body formats Google uses: the newer one (`{"error":{"code":"quota_exceeded","message":…}}`) and the older one (`{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":…,"details":[…]}}`). It keys on the HTTP status first.

Anything matching a `key=…` or `AIza…` pattern is scrubbed before storage. The key is sent in a header, and Google's error bodies don't normally include it or the prompt, but the scrub is cheap.

## 4. User-facing behaviour (refusal contract change)

Add a **third refusal class** to `retrieval-context-prompt-contracts.md` §3.2:

**GENERATION FAILURE** means the answer couldn't be generated because of a system problem, not a gap in the corpus. Exact single-line string:

```
I was unable to generate an answer for you due to a Gemini availability issue. The TPM Unite admin team has been notified and will work on it ASAP.
```

| Trigger source | On generation failure |
|---|---|
| `discord_active` | Post the GENERATION FAILURE string as a reply |
| `discord_passive` | Post nothing (fail closed, as today). Record and alert only |
| regression / CI / manual | Post nothing. The result row carries `final_status = failed` and the reason |

The same string is used for every failure reason. Users never see codes, quota or billing details. Gate precedence is unchanged: Stage 0 SAFETY and the CONTEXT gates run first, and Gemini is never called when they refuse (#76).

### Workflow changes

- **Intake, `Post Answer?`** becomes a three-way switch on `final_status`: `answered` → Prepare Discord Answer, `failed` → **Prepare Discord Generation Failure** (new), anything else → Prepare Discord Refusal.
- **Prepare Discord Generation Failure** posts `generation_failure_text` from the core result. **Finalize Posted Transaction** runs as today.
- **Core, `Build Gemini Result`** calls the classifier, adds the §3.3 fields, `refusal_class` (`context` / `safety` / `generation_failure`) and `generation_failure_text`.

## 5. Where the full record lives

No new transaction columns are needed:

- `rag_transactions.final_status = 'failed'` (exists)
- `rag_transactions.failure_reason` and `refusal_reason` hold the reason from §3.2 (both exist)
- `rag_transactions.generation_metadata` (JSONB, exists) holds every §3.3 field, including `gemini_raw_response`
- the Phoenix Gemini checkpoint carries the same fields, minus the raw body, so failed spans can be filtered by reason and code
- the n8n execution keeps the full HTTP exchange, as it already does

## 6. Alerting to `#bot-ops`

### 6.1 Message format

One short line per alert, with a pointer to the full record. Never the whole Google body:

```
[CRITICAL] Gemini rate limited — 429 RESOURCE_EXHAUSTED: "You exceeded your current quota…" · txn 8f3a… · n8n exec 61234
```

- **Severity, then reason.** Known reasons use a readable label (`credits depleted`, `rate limited`…), and the generic bucket reads "generation failed".
- **Status and code**, then **the first ~150 characters of the message**. For 200 failures, the block or finish reason (`200 blocked: SAFETY`, `200 stopped: MAX_TOKENS`).
- **The action hint** from §3.2, for known reasons only.
- **The transaction id and n8n execution id** of the failed call. Look up the full response in `rag_transactions.generation_metadata` by the transaction id, or open the execution in n8n.

### 6.2 Delivery

This reuses the existing outbox. No new webhook, no migration:

1. When a call fails, a new core node, **Queue Gemini Failure Alert**, adds a row to `rag_incremental_operator_alerts`, the queue the nightly-ingestion alerts already use (its `attempt_id` foreign key is nullable). The node uses `onError: continueRegularOutput`, so alerting can never block or delay the user's reply.
2. The row's `dedupe_key` is `gemini:<transaction_id>`, so the same failed call can't be queued twice, but every failed call gets its own alert.
3. The existing **RAG Incremental Operator Alerts - Phase 9C.5** workflow checks the queue every 5 minutes. It posts to `#bot-ops` through `INCREMENTAL_ALERT_WEBHOOK_URL`, as it does today, and since #86 it fails loudly if that URL is unset. Its formatter, `Prepare Alert Delivery`, gets a branch for `gemini_*` codes that builds the §6.1 line. Nightly-ingestion alerts are formatted exactly as before.

**One alert per failed call.** Counting repeated alerts instead of posting each one is an alert-system improvement for every alert type, not just Gemini. It's deferred in `docs/Launch readiness.md`. Without it, an outage posts one line per failed question. The worst production stretch so far (180 failures, Nov 5–26) averaged about 9 a day, so the volume is manageable for now.

Alerts arrive up to about 5 minutes after the failure, because of the polling interval.

## 7. Credit balance

**There's no API for it.** Google's billing docs say the prepay balance is managed only in AI Studio's Billing tab, and that the API "will only serve requests if you have a positive Prepay credit balance." So the bot can't read the balance. Instead:

1. **Hard signal:** `gemini_credits_depleted` (402) is a critical alert with the action hint. Spend caps show up as `gemini_rate_limited`, and the message says which.
2. **Early warning, without a balance API (can be a follow-up PR):** a daily `info` line in `#bot-ops` with yesterday's Gemini calls, failures by reason, tokens and estimated cost. Tokens come from `usageMetadata`, which is already captured, and the price comes from one config constant. It's an estimate of spend, not of balance.
3. **Operator setting (one-time, manual):** turn on auto-reload in AI Studio, or set a spend cap with a margin, and note the choice in the operator runbook.

## 8. Testing

- **Unit:** `scripts/test-gemini-failure-classification.js`, with fixtures for:
  - success, and success that fails the output contract
  - each well-known failure (402, 429, 401, 403, 404, 500, 503, 408, timeout, no response)
  - the generic bucket: HTTP 418, a blocked prompt, `finishReason: "MAX_TOKENS"`, `finishReason: "SOMETHING_NEW"` and empty candidates. Each must be `gemini_generation_failed` with its raw values captured
  - both error-body formats
  - key scrubbing
  - the alert line, including the 150-character excerpt and the Discord length limit
- **Workflow:** extend the existing workflow tests to check that intake sends `final_status = failed` to the new branch, and that each failed call queues exactly one alert.
- **Live end-to-end failure drills:** see §8.1. These are the exit criteria.
- **Regression:** the retrieval-only suite must be unchanged (this design touches only the generation path).

### 8.1 Live failure drills (exit criteria)

Unit tests prove the classifier. The drills prove the **whole mechanism** against the real Gemini API in production: intake, core, classifier, transaction record, user-facing Discord post, alert queue, outbox delivery and the `#bot-ops` message. **This work is not done until every drill below passes and the evidence is attached to the PR.**

**How faults are injected.** The intake request gets an optional `fault_injection` field. It's honoured **only** when `trigger_source` is `manual` or `evaluator_manual` and `response_mode = discord_test`. For Discord-triggered calls it's ignored and logged, so a member can't trigger it. The fault changes only that one request; production config and `GEMINI_API_KEY` are never touched. Each drill posts its question to the test channel through intake, so the user-facing reply is exercised too, not just the core.

| # | Drill | `fault_injection` | What Gemini actually does | Expected reason | Path it proves |
|---|---|---|---|---|---|
| D1 | Wrong model | `{"model": "gemini-does-not-exist"}` | Real 404 | `gemini_model_not_found` | Named failure with its action hint |
| D2 | Bad API key | `{"api_key": "invalid-drill-key"}` | Real rejection (Google has returned 400 `API_KEY_INVALID` or 401 for this; either is accepted) | `gemini_auth_failed` (401) or `gemini_generation_failed` (400) | Auth handling, or the generic bucket with Google's message verbatim |
| D3 | Mangled request | `{"body_patch": {"generationConfig": {"temperature": "not-a-number"}}}` | Real 400 `INVALID_ARGUMENT` | `gemini_generation_failed` | Generic bucket: verbatim code and message in the alert, full body on the transaction |
| D4 | Unreachable | `{"url": "https://10.255.255.1/"}` with a 5 s timeout | No response | `gemini_unavailable` | Transport failure and timeout handling |
| D5 | Passive failure | D1's fault, sent as `trigger_source = discord_passive` in the test channel | Real 404 | `gemini_model_not_found` | Passive stays silent in Discord but still records and alerts |
| D6 | Recovery | No fault, a known-good question | Normal answer | success | Nothing sticky is left behind; the normal path still answers with citations |

402 (credits depleted) and 429 (rate limited) can't be forced safely in production, so unit fixtures cover them. The D3 path proves the generic route that an unexpected code would take.

**Pass criteria for each failure drill (D1–D5):**

1. **User-facing:** D1–D4 post exactly the GENERATION FAILURE string in the test channel, never the CONTEXT string. D5 posts nothing.
2. **Record:** `rag_transactions` has `final_status = failed`, the expected `failure_reason`, and `generation_metadata` holds the status, code, message and raw response, with no API key or drill key in it.
3. **Alert:** a `#bot-ops` line arrives within 10 minutes in the §6.1 format. Its txn and n8n execution ids open the right records.
4. **Trace:** the Phoenix Gemini span carries the reason and code.

**Evidence attached to the PR:** one screenshot of the test channel, one of `#bot-ops`, and a query output per drill (`SELECT final_status, failure_reason, generation_metadata->'gemini_status_code', generation_metadata->'gemini_error_code' FROM rag_transactions WHERE …`).

**When to rerun:** before merge, and again after any later change to the Gemini node, the classifier, intake routing or the alert workflow. A short runbook entry makes the drills repeatable by anyone with production access.

## 9. Implementation plan

1. Classifier module plus unit tests, built into the n8n node, following the `scripts/build-passive-llm-gate.js` pattern.
2. Core workflow: classifier, 60 s timeout, new output fields, the **Queue Gemini Failure Alert** node, and the guarded `fault_injection` hook (§8.1), with a unit test that Discord-triggered calls ignore it.
3. Intake workflow: three-way `Post Answer?` and the **Prepare Discord Generation Failure** node.
4. Alert workflow: the `gemini_*` branch in the formatter.
5. Docs: contract §3.2 (third class), `docs/Alerting.md`, and the operator runbook (credits, auto-reload, how to look up a transaction from an alert, how to run the drills).
6. Deploy: `npm run n8n:push` for core, intake and alerts.
7. **Exit gate:** run drills D1–D6 (§8.1) in production and attach the evidence to the PR. The PR leaves draft only when all of them pass.

The daily usage line in §7 can follow in a separate PR.

## 10. Open questions for review

1. **Alert latency.** Is a delay of up to 5 minutes fine for critical Gemini alerts, or should critical ones post directly as well as being queued?
2. **Table naming.** Reusing `rag_incremental_operator_alerts` and `INCREMENTAL_ALERT_WEBHOOK_URL` avoids a migration, but the names become misleading. Rename later in a separate PR?
3. **Warnings.** `gemini_output_integrity_failed` is the only warning. Should it alert per window like the others, or only appear in the daily summary?

## Out of scope

The other Phase 1 items: stripping the bot mention from the query, cleaning up the lease table and the thinking-budget cap. Also out of scope: retrying transient Gemini failures (deferred in `docs/Launch readiness.md`), passive measurement (Phase 2), and any change to retrieval, reranking or the CONTEXT and SAFETY classes.

---

## Appendix A — Google's documented codes (reference for reading alerts)

Not used as logic. Use this to interpret the code and message in a `gemini_generation_failed` alert. Sources, read 2026-12-19 (the old `ai.google.dev` URLs now redirect to `aistudio.google.com`):
- [API errors](https://aistudio.google.com/docs/api-errors): status table and error body. Documented for the Interactions API
- [Troubleshooting](https://aistudio.google.com/docs/troubleshooting): retry guidance and 403 cases
- [generateContent reference](https://aistudio.google.com/api-reference/generate-content): `FinishReason` and `BlockReason`
- [Rate limits](https://aistudio.google.com/docs/rate-limits)
- [Billing](https://aistudio.google.com/docs/billing)

Google's rule for anything unlisted: "Any error code not listed above falls back to the `snake_case` version of the HTTP status."

### A.1 HTTP errors

| HTTP | Code(s) | Meaning | Google's guidance |
|---|---|---|---|
| 400 | `invalid_request`, `parameter_unknown` | Malformed request or unknown parameter | Fix the request; don't retry |
| 400 | `failed_precondition` | A prerequisite isn't met, such as billing disabled | Check billing |
| 401 | `authentication` | API key missing, invalid or expired | Check the key |
| 402 | `payment_required` | Prepay credit balance is depleted | Add credits; don't retry |
| 403 | `permission_denied` | Key lacks permission, or project restricted, needs verification or has a billing issue; also a key reported as leaked | Check the project and key |
| 404 | `not_found`, `model_not_found` | Resource or model not found | Check the model name |
| 409 | `already_exists`, `aborted` | Conflict or concurrency failure | Retry at a higher level |
| 416 | `out_of_range` | Parameter outside the valid range | Fix the request |
| 429 | `rate_limit_exceeded`, `too_many_requests` | Per-minute or per-second request or token limit | Back off and retry |
| 429 | `quota_exceeded` | Daily quota exceeded | Wait for the reset (midnight Pacific) or raise the quota |
| 429 | `RESOURCE_EXHAUSTED` (older format) | Rate limit, quota, or the rolling 10-minute spend cap | Check the message |
| 499 | `cancelled` | The client cancelled the request | — |
| 500 | `api_error` | Unexpected server error | Retry |
| 501 | `unimplemented` | Feature not supported | Fix the request |
| 503 | `service_unavailable` | Overloaded or down | Back off and retry |
| 504 | `deadline_exceeded` | Didn't finish within the deadline | Retry |

Google's retry rule: "Only retry on transient errors (like `429`, `408`, or `5xx`). Do not retry on client errors (like `400`, `402`, or `403`)." A monthly tier spend cap pauses the service until the 1st of the month, and the status code for that case isn't documented.

### A.2 Blocked prompt (HTTP 200, no candidates)

`promptFeedback.blockReason`: `SAFETY`, `BLOCKLIST`, `PROHIBITED_CONTENT`, `IMAGE_SAFETY`, `OTHER`, `BLOCK_REASON_UNSPECIFIED`. Google says no candidates are returned "only if there was something wrong with the prompt."

### A.3 Stop reasons (HTTP 200)

`candidates[0].finishReason`:
- `STOP`: normal finish
- `MAX_TOKENS`: hit `maxOutputTokens`. Our 5,000 limit includes thinking tokens
- `SAFETY`, `RECITATION`, `BLOCKLIST`, `PROHIBITED_CONTENT`, `SPII`, `LANGUAGE`: output blocked
- `PUP_LIMITED_DISABLED`: account limited for policy violations. Escalate to Gil
- `OTHER`, `MALFORMED_RESPONSE`, `MISSING_THOUGHT_SIGNATURE`, `FINISH_REASON_UNSPECIFIED`: unknown or malformed
- `MALFORMED_FUNCTION_CALL`, `UNEXPECTED_TOOL_CALL`, `TOO_MANY_TOOL_CALLS`, `IMAGE_*`, `NO_IMAGE`, `ESCALATION`, `CONTINUATION`: shouldn't occur (we send no tools or images). If seen, the API changed under us
