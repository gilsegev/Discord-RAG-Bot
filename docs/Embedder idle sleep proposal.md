# Embedder idle sleep: proposal

**Status:** Proposed · **Owner:** Gil · **Approver:** CtrlAltDeliver (DRI) · **Related:** #93 (reranker retries)

> **Not a launch blocker.** This does not gate the MVP, the beta, or turning the bot on for the Discord community. It is a separate cost improvement that can be done later, if we choose to. The DRI decides whether and when.

## Summary

Let the embedder sleep when nobody is using it, as the reranker already does, and wake both at the same moment.

- **Saves about $9.50 a month.** The embedder costs about $10 a month and was needed only 4–6% of the last 28 days.
- **Should add little or no wait compared with today.** The first question after a quiet spell already waits about 11 seconds for the reranker. If both wake together, the embedder's wake-up of about 8–11 seconds overlaps with that wait instead of adding to it.
- **Needs longer retries first.** The embedder call has no retry today, so turning on sleep alone would make cold questions fail.

This PR is the proposal only. It changes no code, workflow or Railway setting.

## Why the embedder

Average memory billed by Railway, Dec 16–23, at $10 per GB per month:

| Service | Sleeps today | Memory | Per month |
|---|---|---:|---:|
| Embedder | No | 1.01 GB | about $10 |
| Reranker | Yes | 0.04 GB | about $0.40 |

The embedder is the most expensive service in the project. Railway's memory chart keeps showing a sleeping service's last value, so judge savings by billed usage, not the chart.

## What 28 days of real use shows

We replayed every request that reached retrieval from Nov 25 to Dec 23 as if the embedder could sleep. Each request keeps it awake for 10–15 minutes, in line with the 11–13 minutes seen for the reranker in October. The replay includes the nightly runs.

| | Always on (today) | With sleep |
|---|---:|---:|
| Time awake | 100% | 4.4–6.2% |
| Cost per month | about $10 | $0.45–0.83 |
| Wake-ups in 28 days | – | 138–143 |

Who would have hit a cold start:

| Traffic | Requests | Cold |
|---|---:|---:|
| Direct questions (all in the test channel) | 8 | 4 |
| Passive messages | 201 | about 120 |

Nobody waits on passive messages today, because passive posting is off. Once it is on, over half of those replies would start cold.

## What the local benchmark shows

We ran the production embedder code in Docker on a PC on Dec 23, with Python packages matching production.

**Memory**

| State | Process memory | Container total, with file cache |
|---|---:|---:|
| Hot, after 50 requests | 1.35 GB | 2.43 GB |
| Hot, idle for 5 minutes | 1.35 GB | 2.43 GB |
| Model unloaded, process still running | 0.83 GB | 2.39 GB |
| Container stopped (what Railway sleep does) | 0 | 0 |

Unloading only the model barely helps. Stopping the container is what frees the memory.

**Wake-up, from container start to first embedding** (median of 5 runs, model already on disk)

| Condition | Time |
|---|---:|
| Files cached | 8.4 s |
| Files not cached | 10.5 s |
| Files not cached, 1 CPU | 10.4 s |
| Files not cached, 1 CPU, `HF_HUB_OFFLINE=1` | 6.4 s |

Embeddings were identical after every restart, so search quality is unaffected.

## Expected wait on a cold question

| Setup | Extra wait |
|---|---:|
| Today: reranker sleeps, embedder always on | about 11 s (measured in October) |
| Both sleep, woken one after the other | about 20 s (estimate) |
| **Both sleep, woken together (proposed)** | **about 11 s (estimate)** |

## Proposed change

1. **Wake both together.** Just before the embedder call, core sends the reranker a quick `/health` request and doesn't wait for the answer. The embedder call wakes the embedder. The nightly workflow already warms up the reranker in a similar way.
2. **Wait long enough.** Keep trying each service for about 45 seconds.
   - The embedder call has no retry today. The reranker's covers only about 10 seconds.
   - On Dec 23 the reranker went to sleep during a regression run and was away for about 27 seconds. Four requests failed (#93).
   - n8n's built-in retry (5 tries, 5 seconds apart) falls short of this, so it likely needs a small wait loop. That loop must also retry on a 502, which the current settings treat as a normal response.
3. **Fail honestly.** If a service never answers, post the "technical problem" message and send a `#bot-ops` alert, reusing #92. Today the person would be told there isn't enough context.
4. **Cover the nightly job.** Its embedder calls have no retry either, so it should warm up the embedder first.
5. **Start faster.** Set `HF_HUB_OFFLINE=1` on the embedder. The model is already on its volume.
6. **Turn on sleep last,** once 1–5 are live and tested.

## Test plan

End to end in production, with real services:

1. Run the 48-case regression before and after. Outcomes and selected chunks must match.
2. Let both services fall asleep and confirm it in Railway. Ask a real question in the test channel. Repeat three times and record the wait.
3. Make each service unreachable in turn. Expect the technical-problem message and one alert.
4. Check that one nightly run completes with the embedder asleep beforehand.
5. After 48 hours, compare the embedder's billed memory with the 1.01 GB baseline.

**Keep it if** no cold question fails, the extra wait is no more than about 15 seconds, and billed memory is below 0.15 GB.

**Roll back** by turning sleep off and redeploying the embedder. The longer retries can stay.

## What we don't know yet

- **Railway's speed.** Wake-up was measured on a fast PC. Railway's disk and CPU may be slower.
- **The combined wake-up.** The 11-second figure for both together is an estimate until step 2 of the test.
- **Mid-use sleep.** Railway put the reranker to sleep while it was in use on Dec 23. The embedder could see the same, which is why the longer retries come first.
- **Future traffic.** More passive or direct use means more time awake and a smaller saving.

## Decision needed

Should we do this at all, and if so, now or after launch? If yes, the retry fix from #93 comes first.
