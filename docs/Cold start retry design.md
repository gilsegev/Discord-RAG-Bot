# Cold start retries for the reranker and embedder: design

**Status:** Approved Dec 23, with two changes from review · **Owner:** Gil · **Approver:** CtrlAltDeliver (DRI) · **Fixes:** #93 · **Priority:** before beta

## Summary

When the reranker is asleep or restarting, a real question can fail, and the person is wrongly told there isn't enough context. The fix is to keep trying for up to 45 seconds.

The same retry steps go on the embedder call now, even though the embedder doesn't sleep yet. That protects it from restarts today, and it will already be in place when embedder sleep is turned on after launch (#94).

## What happens today

| Call | Tries | Gives up after |
|---|---|---|
| Reranker | 3, 5 seconds apart | about 10 seconds |
| Embedder | 1 | immediately |

| Situation | How long the service is away |
|---|---|
| Reranker waking from sleep (measured Oct 2) | about 11 seconds added to the question |
| Reranker restarted by Railway while in use (Dec 23) | about 27 seconds; 4 requests failed |
| Embedder waking from sleep (local benchmark, Dec 23) | 8–11 seconds |

n8n's built-in retry can't cover this. It is capped at 5 tries, 5 seconds apart, which is about 20 seconds of waiting. It also doesn't retry a 502 or 503, because these calls are set to treat any HTTP reply as a success.

## Design

Both calls get the same small loop in the core workflow:

```text
Prepare request -> Call service -> Got a usable reply? -- yes --> continue as today
                       ^                   |
                       |                   no
                       |                   |
                       +--- Wait 3 s <-- under 45 s,  -- no --> continue as today (recorded as failed)
                           and no second timeout?
```

| Rule | Value | Why |
|---|---|---|
| Try again when | No connection, connection dropped, or HTTP 502, 503 or 504 | These are what a sleeping or restarting service can return |
| Try again only once when | A try hits the 30-second timeout | The service may be busy rather than down, and more tries would add load |
| Don't try again when | Any other reply, including 400 and 500 | Waiting won't fix it |
| Wait between tries | 3 seconds | The answer arrives soon after the service is back |
| Stop starting new tries after | 45 seconds from the first try | Covers the 27-second restart with room to spare |
| Longest single try | 30 seconds | Stops one stuck call from using up the lease |

- **Safe to repeat.** Both services only calculate a result, so trying twice changes nothing.
- **Fits the 2-minute execution lease.** The worst case is about 75 seconds per service, and the lease is renewed between the embedder and the reranker, and again before Gemini.
- **No cost to normal questions.** When the first try works, nothing waits.
- **Replaces the built-in retry** on the reranker, so the two don't multiply.
- **Visible.** The number of tries and the time spent waiting are recorded on the existing Phoenix trace.

## What the person sees

| Situation | Today | After |
|---|---|---|
| Service is up | Normal answer | No change |
| Service is waking or restarting | May get "not enough context" | Normal answer, 10–30 seconds later |
| Service stays down | "Not enough context", no alert | The same, after about 45 seconds, until #95 adds the honest message and the alert (also wanted before beta) |

## Not included

- **Honest message and `#bot-ops` alert** when a service never comes back: #95, next.
- **Turning on embedder sleep, and waking both services together:** #94, after launch.
- **The nightly ingestion job.** Its embedder calls are in Python and have no retry. That is fine while the embedder stays on, but must be fixed as part of #94.
- **Gemini retries:** separate work.

## Test plan

End to end in production, with real services:

| # | Check | How | Pass when |
|---|---|---|---|
| 1 | Normal answers haven't changed | Run the 48-case regression before and after | Outcomes and selected chunks match |
| 2 | Reranker asleep | Confirm it is asleep in Railway, then @mention the bot on Discord | The person gets a normal answer |
| 3 | Service unavailable for a while | Restart the reranker by hand and ask a question during the gap. Repeat for the embedder | Normal answer, with more than one try recorded |
| 4 | Service never comes back | Send one request with a dead reranker address, then one with a dead embedder address | Stops after about 45 seconds, saves the failure and releases its lease |

- **Check 3 proves the fix.** The old settings already got through a normal reranker wake-up in October. For the reranker, the gap must outlast the roughly 10 seconds that today's retries cover.
- **The embedder does not sleep yet.** Restarting it by hand creates the same gap. Its real sleep test belongs to #94.

### When to test

Any time of day works, since traffic is low, except around the nightly run at 03:00 UTC (9 PM US Central in winter). Keep live tests out of 02:00–05:00 UTC, and check that no nightly run is active before restarting anything.

### Tell the team first

Post in `#bot-ops` before check 2 starts and again when testing ends:

> **Planned test starting.** We're restarting the reranker and embedder to test the fix for #93. Bot answers may be up to a minute slower until we post that we're done. This test shouldn't trigger any alerts, so treat any alert you see as real.

> **Planned test finished.** The reranker and embedder are back to normal. Result: (pass or fail, in one line).

If testing stops early or something breaks, say so in the channel straight away.

**Done when** all four checks pass. Turning on embedder sleep (#94) still needs its own check with the embedder really asleep.

**Roll back** by restoring the previous core workflow.

## What we don't know yet

- **Whether Railway ever returns a 502 or 503 here.** We have only seen refused connections. The loop handles both.
- **Whether a restart can take longer than 45 seconds.** The longest seen is about 27. The recorded waiting time will show if the limit needs to change.

## Decision

Approved by CtrlAltDeliver on Dec 23: build it for both calls, with the 45-second limit. Review added the single retry after a timeout, and keeping tests away from the nightly run.
