# Embedder idle sleep: implementation design

**Status:** Design for review, nothing built · **Owner:** Gil · **Approver:** CtrlAltDeliver (DRI) · **Implements:** `docs/Embedder idle sleep proposal.md` (#94)

## Summary

Let the embedder sleep when idle, and wake it together with the reranker. #94 approved this "after launch, once issue #93 is done". #93 is done; launch is not.

- **Three small changes, then one switch.** Wake the reranker early, make the nightly job's embedder calls retry, and start the embedder faster. Turning sleep on is a separate one-line change, made last.
- **Expected result:** about $9.50 a month saved, with about the same wait on a cold question as today (around 11 seconds, estimated).
- **Search results don't change.** The model, scoring and thresholds stay the same.

## What is already in place

| Item in #94 | State |
|---|---|
| Keep trying each service for 45 seconds | Live since Dec 23 (#99) |
| Honest message and `#bot-ops` alert if a service never comes back | Not built. Tracked in #95, and must be live before sleep is turned on |
| Wake both together | This design, change 1 |
| Cover the nightly job | This design, change 2 |
| Start faster | This design, change 3 |
| Turn on sleep | This design, change 4 |

## What changes

### 1. Wake the reranker early

File: `workflows/n8n/rag-core-execution-phase-8.json`

```text
Today:  safety gate -> embedder (wakes) -> Qdrant -> reranker (wakes)      two waits in a row
After:  safety gate -> nudge reranker -> embedder (wakes) -> Qdrant -> reranker (already waking)
```

Add one step, `Wake Reranker`, between `Send Phoenix Start Checkpoint` and `Prepare Embedding Request`. It calls the reranker's `/health`, waits at most 1 second, and carries on whatever the result.

- **Why wait up to 1 second?** n8n runs steps one after another, so a call that waits for nothing isn't dependable. The limit costs a cold question up to 1 second. When the reranker is awake, the reply should be almost immediate.
- **No extra wake-ups.** The step sits after the safety gate, and every question that gets that far already calls the reranker.
- **The 45-second retry window isn't shortened,** because its clock starts in the next step.

### 2. Make the nightly job retry

Files: new `ingestion/embedding_client.py`, used by `incremental_planner.py`, `incremental_executor.py` and `candidate_rebuild.py`

**The problem:** the nightly job calls the embedder from Python in three places, and none of them retries. The first call is in the planning step, before the existing reranker warm-up. With the embedder asleep, planning would fail, the night would be recorded as blocked, and new messages would wait for a later run.

**The fix:** one shared function replaces the three copies and follows the same rules as #99:

| Rule | Value |
|---|---|
| Try again on | No connection, dropped connection, or HTTP 502, 503, 504 |
| Try again only once on | A timeout or an unreadable reply |
| Don't try again on | Any other reply, including 400 and 500 |
| Wait between tries | 3 seconds |
| Stop starting new tries after | 45 seconds from the first try |

The 180-second limit on a single call stays, and so do the callers' model and dimension checks.

**Difference from #94:** the proposal suggested a warm-up call first. Retrying every call also covers the embedder going away partway through a run, as the reranker did on Dec 23. A warm-up would not.

### 3. Start the embedder faster

Set `HF_HUB_OFFLINE=1` as a Railway variable on the embedder. It skips the online model check at startup, which cut a cold start from 10.4 to 6.4 seconds in the local benchmark.

- **Why a variable and not the Dockerfile?** A new local setup starts with an empty model folder and must be able to download.
- **Risk:** if the Railway volume is ever lost, the embedder won't start until the variable is removed. The runbook will say so.

### 4. Turn on sleep (separate PR, last)

File: `deploy/phase0/embedder/railway.json`, adding `"sleepApplication": true`, as the reranker has.

It stays out of the implementation PR because any later embedder deploy would turn sleep on early. The embedder and reranker aren't connected to GitHub in Railway, so merging alone deploys nothing.

### Docs

Update `docs/Railway migration.md`: add embedder sleep, and correct the reranker section, which still describes the old three attempts.

## Order of work

1. Review this design.
2. Build changes 1–3 and their tests in this PR.
3. **After launch, with #95 live:** deploy changes 1–3 and run checks 1–2 below while the embedder is still always on.
4. Merge and deploy the switch, then run checks 3–7.
5. Keep it or roll back.

#101, #103 and #104 edit the same core workflow file, so change 1 should be rebased on whichever of them have merged.

## How we validate it

### Before production

| Check | Pass when |
|---|---|
| Python retry tests against a fake embedder: refused then up, 502/503/504, 400/500, timeout, never comes back | Each case follows the table above |
| Existing planner, executor and candidate tests | No new failures |
| Workflow test | `Wake Reranker` is in the right place, is limited to 1 second and can't stop a question |
| Production embedder image run locally with `HF_HUB_OFFLINE=1` and a filled model folder | It starts, and its vectors match those from before |

### In production

| # | Check | Pass when |
|---|---|---|
| 1 | 48-case regression before and after changes 1–3 | Outcomes and selected chunks match |
| 2 | Restart the embedder by hand, then start a nightly dry run during the gap | The plan completes, and the worker logs show more than one try |
| 3 | Both services show `SLEEPING` in Railway, then a real @mention in the test channel. Three times | Normal answer each time, with no more than about 15 seconds of extra wait |
| 4 | Compare wake-up times in the check 3 runs | The two wake-ups overlap: the reranker is ready, or nearly ready, when its turn comes |
| 5 | One nightly run that has new messages, with the embedder asleep beforehand | The run completes and the new messages are searchable |
| 6 | Make each service unreachable in turn | Technical-problem message and one alert (from #95) |
| 7 | Billed embedder memory over 48 hours | Below 0.15 GB, against 1.01 GB today |

- **Don't check for sleep by calling `/health`,** because that wakes the service. Use Railway's status.
- **Check 2 needs pending messages,** or the plan never calls the embedder. Check 5 has the same need.
- **Timing:** keep manual tests out of 02:00–05:00 UTC, and post in `#bot-ops` before and after, as for #93.

**Keep it if** all seven pass. **Roll back** by setting `sleepApplication` to `false` and redeploying the embedder. Changes 1–3 can stay.

## What we don't know yet

- **Wake-up time on Railway.** The 8–11 seconds was measured on a PC. Check 3 gives the real number.
- **Whether a nudge cut off at 1 second always wakes the reranker.** In October a refused call was enough to wake it. Check 4 confirms it, and if it fails the limit can be raised.
- **Whether the embedder can be put to sleep mid-use.** The retries cover an absence of up to about 45 seconds.

## Decision needed

1. Is this design OK to build?
2. Should changes 1–3 also wait for launch? This design assumes yes, following the #94 approval. Only change 4 introduces sleep.
