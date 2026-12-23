# Cold start retries for the reranker and embedder: design

**Status:** Proposed · **Owner:** Gil · **Approver:** CtrlAltDeliver (DRI) · **Fixes:** #93 · **Priority:** before beta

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
                       +--- Wait 3 s <-- under 45 s? -- no --> continue as today (recorded as failed)
```

| Rule | Value | Why |
|---|---|---|
| Try again when | No connection, connection dropped, timeout, or HTTP 502, 503 or 504 | These are what a sleeping or restarting service can return |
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
| Service stays down | "Not enough context", no alert | The same, after about 45 seconds, until #95 adds the honest message and the alert |

## Not included

- **Honest message and `#bot-ops` alert** when a service never comes back: #95, next.
- **Turning on embedder sleep, and waking both services together:** #94, after launch.
- **The nightly ingestion job.** Its embedder calls are in Python and have no retry. That is fine while the embedder stays on, but must be fixed as part of #94.
- **Gemini retries:** separate work.

## Test plan

End to end in production, with real services:

1. **Regression.** Run the 48 cases before and after. Outcomes and selected chunks must match.
2. **Reranker asleep.** Confirm in Railway that it is sleeping, then ask a real question. Expect a normal answer. Repeat once.
3. **Reranker restarted.** Restart it and ask a question straight away. Expect a normal answer.
4. **Embedder restarted.** Same test. This validates the embedder before it is ever allowed to sleep.
5. **Service unreachable.** Send one request with the reranker address pointing nowhere, then one for the embedder. Each must stop after about 45 seconds, finish cleanly and release its lease.

**Done when** all five pass. Turning on embedder sleep (#94) still needs its own check with the embedder really asleep.

**Roll back** by restoring the previous core workflow.

## What we don't know yet

- **Whether Railway ever returns a 502 or 503 here.** We have only seen refused connections. The loop handles both.
- **Whether a restart can take longer than 45 seconds.** The longest seen is about 27. The recorded waiting time will show if the limit needs to change.

## Decision needed

Approve building this for both calls, with a 45-second limit?
