# Gemini Failure Handling — Design Proposal

**Status:** Draft for review · **Scope:** Launch readiness Phase 1, items 1–3 · **Approver:** CtrlAltDeliver (DRI)

Related: `docs/Launch readiness.md` (Phase 1), `docs/retrieval-context-prompt-contracts.md` §3.2 (refusal contract), `docs/Alerting.md` (routing and severities), `docs/Phase 9C.5 operator runbook.md` (alert outbox).

## 1. Goal

When the Gemini call fails, the bot must:

1. **Detect** the failure precisely: what failed and why, from the HTTP status, the error body and the response's block or finish reasons.
2. **Tell the user the truth.** A generation failure must post its own message, not the "not enough context" refusal.
3. **Tell the maintainers.** Every failure is recorded with a specific reason, and failures raise an alert in `#bot-ops` without flooding it.

Passive posting (Phase 2/3) must not be turned on until this is live.

## 2. What happens today

- `RAG Core Execution - Phase 8` → **Gemini Generation** (HTTP node, `neverError: true`, no retry) → **Build Gemini Result**.
- **Build Gemini Result** already sets `generation_failed`, `final_status = 'failed'` and a coarse `gemini_failure_reason`: `gemini_model_not_found` (404), `gemini_auth_failed` (401/403), `gemini_output_integrity_failed`, `gemini_malformed_response`, and a catch-all `gemini_api_failed` for everything else, including 402, 429 and 5xx.
- **The bug is in intake.** In `RAG Intake + Routing - Phase 9`, **Post Answer?** checks only `final_status == 'answered'`. Its false branch goes to **Prepare Discord Refusal**, which always posts `refusal_text` (the CONTEXT string). A failed generation is therefore posted as "I don't have enough TPM Unite specific context…". The Nov 26 out-of-credits Meta question did exactly this.
- No alert is raised. The failure is visible only in Phoenix and in `rag_transactions`, if someone looks.

## 3. What Gemini can return

Sources: Google's official docs, read 2026-12-19 (the old `ai.google.dev` URLs now redirect to `aistudio.google.com`):
- [API errors](https://aistudio.google.com/docs/api-errors): status table and error body
- [Troubleshooting](https://aistudio.google.com/docs/troubleshooting): retry guidance and 403 cases
- [generateContent reference](https://aistudio.google.com/api-reference/generate-content): `FinishReason` and `BlockReason` enums
- [Rate limits](https://aistudio.google.com/docs/rate-limits)
- [Billing](https://aistudio.google.com/docs/billing)

Caveats that shape the design:

- **The status table is documented for the Interactions API**, with a snake_case body (`{"error":{"code":"quota_exceeded","message":"…"}}`). `generateContent` has historically returned the Google-standard body (`{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"…","details":[…]}}`). The docs don't say which shape `generateContent` uses today, so **the classifier reads both shapes and keys primarily on the HTTP status**.
- Google's rule for undocumented codes: "Any error code not listed above falls back to the `snake_case` version of the HTTP status." The list is therefore not closed. That is why the design always has an **unknown** bucket.
- Retry rule from the docs: "Only retry on transient errors (like `429`, `408`, or `5xx`). Do not retry on client errors (like `400`, `402`, or `403`)."
- **A response can be HTTP 200 and still fail.** A blocked prompt returns no candidates and sets `promptFeedback.blockReason`. A candidate can stop for reasons other than `STOP`.

## 4. Classification

A single pure function, `classifyGeminiResponse(statusCode, body, transportError)`, returns:
- `outcome`: `success` / `failure`
- `gemini_failure_reason`: the machine code below
- `severity`: `critical` / `warning`
- `retryable`: true or false
- `detail`: raw status, `error.code`, `error.status`, first 300 characters of `error.message`, `blockReason`, `finishReason`, `retryDelay` if present

Evaluation order: transport → HTTP status → `promptFeedback.blockReason` → `finishReason` → the existing output contract checks.

### 4.1 Transport and HTTP status

| Condition | Gemini code(s) | `gemini_failure_reason` | Retry | Severity | Meaning / operator action |
|---|---|---|---|---|---|
| No response, connection error, n8n timeout (status 0) | — | `gemini_unreachable` | yes | critical | Network or DNS problem, or Gemini down |
| 400 | `failed_precondition` | `gemini_billing_blocked` | no | critical | Billing disabled. Fix in AI Studio |
| 400, 416, 501 | `invalid_request`, `parameter_unknown`, `out_of_range`, `unimplemented` | `gemini_bad_request` | no | critical | Our request is wrong (code or model change). Fix the workflow |
| 401 | `authentication` | `gemini_auth_failed` | no | critical | Key missing, invalid or expired. Rotate `GEMINI_API_KEY` |
| **402** | `payment_required` | **`gemini_credits_depleted`** | **no** | critical | Prepay balance is empty. Add credits in AI Studio → Billing |
| 403 | `permission_denied` (incl. leaked key, verification, billing issue) | `gemini_permission_denied` | no | critical | Project restricted or key revoked. Message text says which |
| 404 | `not_found`, `model_not_found` | `gemini_model_not_found` | no | critical | Model name retired or wrong |
| 408, 504 | `deadline_exceeded` | `gemini_timeout` | yes | critical | Slow upstream |
| 409 | `aborted` | `gemini_aborted` | yes | warning | Transient conflict |
| 429 | `rate_limit_exceeded`, `too_many_requests` | `gemini_rate_limited` | yes (backoff) | critical | Per-minute limit. Will self-heal |
| 429 | `quota_exceeded`, or a message naming daily quota or spend cap | `gemini_quota_exhausted` | no | critical | Daily quota, 10-minute spend cap or monthly tier cap. Won't heal until reset |
| 429, cause not determinable | `RESOURCE_EXHAUSTED` only | `gemini_rate_limited` | yes, once | critical | Treated as transient. Raw body kept for diagnosis |
| 499 | `cancelled` | `gemini_cancelled` | yes | warning | Request cut off (our timeout) |
| 500, 503 | `api_error`, `service_unavailable` | `gemini_unavailable` | yes | critical | Gemini overloaded or down |
| **Any other 4xx** | anything | **`gemini_unknown_client_error`** | no | critical | Unlisted code. Raw status and body in the alert |
| **Any other 5xx** | anything | **`gemini_unknown_server_error`** | yes, once | critical | Unlisted code. Raw status and body in the alert |
| **Any other status** (1xx/3xx/unexpected) | anything | **`gemini_unknown_status`** | no | critical | Unlisted code. Raw status and body in the alert |

### 4.2 HTTP 200 that still failed

| Condition | `gemini_failure_reason` | Retry | Severity | Notes |
|---|---|---|---|---|
| `promptFeedback.blockReason` set (`SAFETY`, `BLOCKLIST`, `PROHIBITED_CONTENT`, `IMAGE_SAFETY`, `OTHER`, unspecified), no candidates | `gemini_prompt_blocked` | no | warning | Gemini refused the prompt. Stage 0 should have caught PII cases, so a burst here is worth reviewing |
| No candidates, no `blockReason` | `gemini_malformed_response` | yes, once | warning | Not documented. Treated as malformed |
| `finishReason = MAX_TOKENS` | `gemini_output_truncated` | no | warning | `maxOutputTokens: 5000` includes thinking tokens. A rise means the cap or prompt needs tuning |
| `finishReason` in `SAFETY`, `RECITATION`, `BLOCKLIST`, `PROHIBITED_CONTENT`, `SPII`, `LANGUAGE` | `gemini_output_blocked` | no | warning | Sub-reason kept in `detail.finish_reason` |
| `finishReason = PUP_LIMITED_DISABLED` | `gemini_account_restricted` | no | critical | Account limited for policy violations. Escalate to Gil |
| `finishReason` in `OTHER`, `MALFORMED_RESPONSE`, `MISSING_THOUGHT_SIGNATURE`, `FINISH_REASON_UNSPECIFIED`, or missing | `gemini_malformed_response` | yes, once | warning | |
| `finishReason` in the image and tool values (`IMAGE_*`, `NO_IMAGE`, `MALFORMED_FUNCTION_CALL`, `UNEXPECTED_TOOL_CALL`, `TOO_MANY_TOOL_CALLS`), or `ESCALATION`, `CONTINUATION` | `gemini_unexpected_finish_reason` | no | critical | We send no tools or images, so these mean the API changed under us |
| **Any `finishReason` not in the documented enum** | **`gemini_unknown_finish_reason`** | no | critical | Unknown bucket. Raw value in the alert |
| `finishReason = STOP` but the JSON contract is invalid, or drafting text leaked | `gemini_output_integrity_failed` | no | warning | Existing check, unchanged |
| `finishReason = STOP`, valid contract | **success** | — | — | The citation guard and model-refusal handling continue as today (those are CONTEXT refusals, not failures) |

This gives the three-way split you asked for: **success**, **known failure** (a specific reason, reported) and **unknown** (`gemini_unknown_*`, always reported as critical, with the raw values).

### 4.3 Retry policy

- **Only `retryable` classes get retried**, at most **one retry** for active calls. The wait is `retryDelay` from the body when present (capped at 10 s), otherwise 3 s.
- Retrying doesn't change classification. After the last attempt, the final outcome is what gets recorded and alerted.
- **Passive and regression runs don't retry**, which avoids spending latency and quota on messages that may never post.
- An explicit request timeout of 60 s is set on the HTTP node, so a hung call becomes `gemini_unreachable` or `gemini_timeout` instead of hanging the execution lease.

## 5. User-facing behaviour (refusal contract change)

Add a **third refusal class** to `retrieval-context-prompt-contracts.md` §3.2:

**GENERATION FAILURE** means the answer couldn't be generated because of a system problem, not a gap in the corpus. Proposed exact single-line string (wording is CtrlAltDeliver's call):

```
I couldn't generate an answer right now because of a temporary problem on my side, please try again in a few minutes.
```

Rules:

| Trigger source | On generation failure |
|---|---|
| `discord_active` | Post the GENERATION FAILURE string as a reply |
| `discord_passive` | Post nothing (fail closed, as today). Record and alert only |
| regression / CI / manual | Post nothing. The result row carries `final_status = failed` and the specific reason |

The taxonomy table in §3.2.2 gains one row per `gemini_*` reason above, all mapped to the GENERATION FAILURE string. The stage is "Generation", after context assembly. Gate precedence is unchanged: Stage 0 SAFETY and the CONTEXT gates run first, and Gemini is never called when they refuse (#76).

The same string is used for every failure reason. Users never see codes, quota or billing details.

### Workflow changes

- **Intake, `Post Answer?`** becomes a three-way switch on `final_status`: `answered` → Prepare Discord Answer, `failed` → **Prepare Discord Generation Failure** (new), anything else → Prepare Discord Refusal.
- **Prepare Discord Generation Failure** posts `generation_failure_text` from the core result and stamps `response_status`. **Finalize Posted Transaction** runs as today.
- **Core, `Build Gemini Result`** calls the classifier instead of the inline status checks and adds `refusal_class` (`context` / `safety` / `generation_failure`) plus `generation_failure_text` to its output.

## 6. Recording

No new transaction columns are needed:

- `rag_transactions.final_status = 'failed'` (exists)
- `rag_transactions.failure_reason` and `refusal_reason` = the specific `gemini_*` code (both columns exist; today only `refusal_reason` is filled)
- `rag_transactions.generation_metadata` (JSONB, exists) gets `{ gemini_status_code, gemini_error_code, gemini_error_status, gemini_error_message, gemini_block_reason, gemini_finish_reason, gemini_retry_count, refusal_class }`. The message is truncated to 300 characters and never contains the API key: the key is sent in a header, and the code also scrubs `key=` patterns.
- The Phoenix Gemini checkpoint gets the same fields, so failed spans can be filtered by reason.

## 7. Alerting to `#bot-ops`

**Reuse the existing outbox.** No second delivery path.

- Failures are queued into `rag_incremental_operator_alerts` (its `attempt_id` foreign key is nullable). The existing **RAG Incremental Operator Alerts - Phase 9C.5** workflow already delivers that queue to `#bot-ops` every 5 minutes through `INCREMENTAL_ALERT_WEBHOOK_URL`. It already retries failed deliveries, and since #86 it fails loudly when the URL is unset.
- **New core node: `Queue Gemini Failure Alert`** (Postgres, `onError: continueRegularOutput`, so alerting can never block or delay the user's reply). It runs when `generation_failed` and `severity` is set.
- **Deduplication, so an outage doesn't flood the channel:** `dedupe_key = 'gemini:' || reason || ':' || <10-minute bucket>`. On conflict, the queued row's `alert_payload.count` goes up and `last_seen_at` is updated (`ON CONFLICT (dedupe_key) DO UPDATE`). A 30-minute outage gives at most about 3 messages per reason, each with a count.
- **Formatter:** `Prepare Alert Delivery` branches on `alert_code` prefix. For `gemini_*` it posts, for example: `[CRITICAL] Gemini generation failed: gemini_credits_depleted ×4 (402 payment_required) since 14:02 UTC — add credits in AI Studio → Billing`. The action hint comes from the §4 tables. Nightly-ingestion alerts are formatted exactly as today.
- **Severity:** `critical` and `warning` both go to `#bot-ops`, prefixed so they're easy to tell apart. `docs/Alerting.md` already names Gemini unavailable as critical.
- **Latency:** up to 5 minutes from failure to message, from the outbox poll. That's acceptable for v1. See open question 2.

## 8. Credit balance

**There's no API for it.** Google's billing docs say balance management is done only in AI Studio's Billing tab, and that the API "will only serve requests if you have a positive Prepay credit balance." So the bot can't read the balance. Instead:

1. **Hard signal:** `402 gemini_credits_depleted` is a critical alert that says exactly what to do. The same goes for 429 spend-cap cases.
2. **Early warning, without a balance API:** a daily `info` line in `#bot-ops` with yesterday's Gemini usage (calls, failures by reason, prompt/output/thinking tokens and an estimated cost). Token counts come from `usageMetadata`, which is already captured per call, and the price comes from one config constant. It's an estimate of spend, not of balance.
3. **Operator setting (one-time, manual):** turn on auto-reload in AI Studio, or set a spend cap with a margin, and note the choice in the operator runbook.

## 9. Testing

- **Unit:** `scripts/test-gemini-failure-classification.js`. One fixture per row in §4.1 and §4.2, both error-body shapes, plus:
  - deliberately unknown inputs (HTTP 418, `finishReason: "SOMETHING_NEW"`), which must classify as `gemini_unknown_*`
  - a body containing `key=AIza…`, which must be scrubbed
- **Workflow:** extend the existing workflow tests so they check that intake routes `final_status = failed` to the new branch, and that the alert insert uses the dedupe key.
- **Live (production, safe):** a manual run of the core with a deliberately wrong model name in `gemini_url`, which gives a real 404. Expected:
  - the GENERATION FAILURE string in the test channel
  - a `rag_transactions` row with `failure_reason = gemini_model_not_found`
  - one `#bot-ops` message, and a second run within 10 minutes increments the count instead of posting again
- **Regression:** the retrieval-only regression suite must be unchanged (this design touches only the generation path).

## 10. Implementation plan

1. Classifier module plus unit tests. The code is shared by building it into the n8n node, following the `scripts/build-passive-llm-gate.js` pattern.
2. Core workflow: classifier, bounded retry, explicit timeout, new output fields, `Queue Gemini Failure Alert` node.
3. Intake workflow: three-way `Post Answer?` and the Prepare Discord Generation Failure node.
4. Alert workflow: `gemini_*` formatter, plus the daily usage line (can follow in a second PR).
5. Contract doc §3.2 and `docs/Alerting.md` updated. Operator runbook gets the credit and auto-reload steps.
6. Deploy: `npm run n8n:push` for core, intake and alerts, then the live test in §9.

No database migration is needed for items 1–3. The upsert works on the existing `dedupe_key UNIQUE`.

## 11. Open questions for review

1. **The user string.** Is the proposed wording right? Should it suggest asking the community, as the CONTEXT string does?
2. **Alert latency.** Is a delay of up to 5 minutes fine for critical Gemini alerts, or should critical ones post directly as well as being queued?
3. **Table naming.** Reusing `rag_incremental_operator_alerts` and `INCREMENTAL_ALERT_WEBHOOK_URL` avoids a migration and a second webhook, but the names become misleading. Rename later in a separate PR?
4. **429 retry on active calls.** One retry adds up to about 10 s to a 15–35 s answer. Keep it, or fail fast?
5. **Warnings.** Should warning-severity reasons (prompt blocked, truncated, integrity) alert per event, or only appear in the daily summary?

## Out of scope

The other Phase 1 items: stripping the bot mention from the query, cleaning up the lease table and the thinking-budget cap. Also out of scope: passive measurement (Phase 2) and any change to retrieval, reranking or the CONTEXT and SAFETY classes.
