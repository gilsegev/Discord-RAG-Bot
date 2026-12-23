# Discord RAG Bot — Launch Readiness

**Owner (DRI):** CtrlAltDeliver · **Status:** In progress

> The passive non-question filter is already built and running in shadow mode (#62/#76). Launch = proving it (Phase 2) and enabling posting (Phase 3), not building it.

---

## Phase 0 — Stabilize (first week)

- [x] **Get Git in sync with what's live.** Deleted 23 stale `codex/`/`agent/` branches (all merged/closed PRs).
- [x] **Merge `codex/reranker-idle-sleep`** — done via PR #79 (resolved its runner conflict by taking main's runner; idle-sleep + wake-retry landed).
- [x] **Decide the 2 failing tests in `ingestion/test_reply_roots.py`** — decided: **tests stale, code right.** #63 made `thread_id` metadata-only after #50 wrote the tests assuming it's always empty. Assertions updated in PR #83 (tests only; full ingestion suite 75/75 OK).
- [x] **Confirm the nightly runs are running** — checked 2026-12-10: healthy Nov 27–Dec 4 (baseline 43/1/4 every night), then **stuck again Dec 5→10**. Dec 5 run `scheduled-phase9c5-66680-66681` died at *Require Accepted Baseline* (42/2/4: RQ-001 `reranker_failed`, likely reranker cold start) and was left in `created`, so every later night was blocked as `overlapping_incremental_run`. Cleared 2026-12-10 with `rag_fail_incremental_run(...)` (guarded: only fails a `created` run while serving). **Re-check the Dec 11 03:00 UTC run.** All 10 operator alerts since Nov 25 were `queued`, never delivered.
- [ ] **Investigate why n8n execution 55075 errored on Nov 3** — likely the same pattern as Dec 5 (baseline gate throws → run left `created` → all later nights blocked). Confirm with the Nov 2–4 `rag_regression_runs` counts. **Fix so it can't recur:** warm the reranker before the baseline + mark the run failed when the gate throws (scheduled-run workflow); then loosen exact 43/1/4 to "no worse than accepted".
- [ ] **Commit `deploy/phase0/discord-mcp/`** (9 files, `node_modules` ignored, no secrets) + add the read-only DB-user SQL (`discord_mcp_ro`) to `deploy/phase0/sql/`. Runs on Railway but isn't in Git.

## Phase 0b — Close out the PR/issue backlog 

- [x] **#40** PII/safety refusal contract — **merged** (now the baseline for the Phase 1 generation-failure split).
- [x] **#77** Referral design — **merged** (design docs now in `docs/`). Deferred-referral *build* still wants a tracking issue so it isn't forgotten.
- [x] **#29** Regression calibration — **closed** (stale; relabels backwards after #31).
- [x] **#48** Contributor permissions — **closed** (permissions model already implemented).
- [x] **#75, #17** — **closing** (fixed by #76/#50).
- [x] **#27** RQ-010 — **resolved**: fresh run (2026-11-30) confirmed known corpus gap; marked provisional in PR #81 (kept `answer`, not `refuse`). Merge #81 → post comment → close #27.
- [ ] **#61** Temporal caveats — **fix before beta** (scoped; the real pre-beta eval build).

## Phase 1 — Production hardening (the "I'll know when it breaks" gate)

> The first three items are covered by the Gemini failure-handling work: `docs/Gemini failure handling design.md` (approved in PR #90, PR #92). Live in production since Dec 23, 2026, and all five failure drills passed. Still open: surfacing the credit balance, and the DRI confirming the alert channel. Retrying transient failures is approved and comes next.

- [x] **Split generation-failure from no-context** (highest value). A Gemini/API failure must post a *different* user message than a real no-context refusal, and set its own `refusal_reason`. → extends my PR #40 taxonomy with a `generation_failure` class (alongside CONTEXT / SAFETY). This is what makes the next item possible.
- [ ] **Alert on Gemini failures** + surface the credit balance. 
- [ ] **Get alerts routed to me** — `INCREMENTAL_ALERT_WEBHOOK_URL` (nightly ingestion) + the new Gemini alert → a channel I actively watch.
- [ ] **Strip the bot mention token** (`<@…>`) from the search query before embedding — noise on every active call.
- [ ] **Clean up the execution-lease table** (~9,999 rows since July). Cosmetic, not answer-affecting.
- [ ] *(Optional, measure first)* cap Gemini's thinking-token budget to cut latency — regression-check before shipping; cold-start first-question latency is ~30–35s, warm ~15–20s.

## Phase 2 — Beta: prove the passive filter (my go/no-go)

The non-question filter exists but runs shadow-only (never posts). Gemini decides `should_post` after retrieval.

- [ ] **Measure accuracy** against the labeled historical replay (~192 messages) — false-admit (posts noise) and false-ignore (misses a real question) rates.
- [ ] **Set the bar** — what false-admit/false-ignore rate I'll accept before posting live. *(My decision — write the number down here: __________.)*
- [ ] **Tune** the filter / optional cheap pre-filter (must stay no-regex, per the retired `passive-intent-v1` lesson).
- [ ] **Confirm the Phase 1 alerting is live** — do not open the passive floodgates without failure visibility.

## Phase 3 — Go live

- [ ] **Flip passive posting on** (my sign-off).
- [ ] **Watch closely** for the first days — latency, false-admits, member reactions (feedback loop is verified: 👍/👎 persist, 👎 auto-queues for review).
- [ ] **Launch announcement** — align with Gil before it goes out.

## Deferred (post-launch)

- [ ] **Referrals** — build from PR #77's deterministic lookup-table design. Test: a known opted-in user is found; an unknown user returns nothing unrelated.
- [ ] **Retry transient Gemini failures** (429 rate limit, 5xx, timeouts) — **approved, next after the Phase 1 failure handling.** Not a beta gate. Today a failed Gemini call is final on the first attempt. The design needs to weigh the extra latency on user answers (a retry can add ~10 s to a 15–35 s answer), quota spent during rate limits, and the execution lease. Split out of the Phase 1 Gemini failure-handling design (`docs/Gemini failure handling design.md`).
- [ ] **Aggregate repeated alerts** (all alert types, not Gemini-only) — when the same alert fires several times within a short window (5–10 min), post one `#bot-ops` line with a count and first-seen time instead of one line each. Today every alert is its own message: nightly-ingestion alerts are already one per attempt, and Gemini failures will be one per failed call, so an outage posts a line per failed question (the worst stretch so far, Nov 5–26, averaged about 8 a day). Likely shape: group by alert code within a time window in the shared alert outbox (`rag_incremental_operator_alerts` + the operator-alerts workflow) and increment a count while the row is queued. Design it for every alert source at once.

---

## Quick reference

- **Prod access:** `railway login` → `railway link -p Discord-RAG-Bot -e production` → `railway ssh --service postgres`
- **Change flow:** branch → tests → merge → Railway auto-deploys → `npm run n8n:push -- <workflow.json>`; secrets live only in Railway variables, never committed
- **Daily health check:** the `rag_incremental_run_reports` query above
- **Operator runbook:** `docs/Phase 9C.5 operator runbook.md`
