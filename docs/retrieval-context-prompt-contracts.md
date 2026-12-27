# TPM Unite RAG Bot — Retrieval, Context & Prompt Contracts

**Owner:** Hemanth Aragonda · **Status:** Draft for review · **Related:** Arch Overview; Product Vision & Requirements; Evaluation & Feedback Scoring Design

## Purpose

This document defines three contracts that n8n needs before it can query Qdrant, assemble context, and generate answers. Without these contracts, n8n will retrieve "some chunks" but not necessarily the right ones, send unstructured context to the LLM, and produce answers with no consistent refusal or citation behaviour.

The three contracts are:
1. **Retrieval Contract** — how n8n queries Qdrant
2. **Context Assembly Contract** — what gets sent to the LLM
3. **Prompt/Response Contract** — how the bot answers and refuses

---

## 1. Retrieval Contract

### 1.1 Query text format

All queries sent to Qdrant must use the Nomic task-instruction prefix:

```
search_query: <user question text>
```

This prefix is not optional. Nomic Embed v1.5 was trained with task prefixes — omitting `search_query:` on queries while using `search_document:` on indexed chunks degrades retrieval quality. Documents in the index are already stored with `search_document:` prefix applied at embed time.

### 1.2 Embedding model

| Setting | Value |
|---|---|
| Model | `nomic-ai/nomic-embed-text-v1.5` |
| Vector size | 768 |
| Distance metric | Cosine |
| Normalization | Required — vectors are L2-normalized at index time |

### 1.3 Retrieval stages and score definitions

Two-stage retrieval — broad recall first, then rerank. Two separate scoring systems are in use and must not be confused:

| Term | System | Scale | Starting threshold | Usage |
|---|---|---|---|---|
| `retrieval_score` | Qdrant cosine similarity | 0.0 – 1.0 | 0.55 | Stage 1 — filters weak Qdrant results before reranking |
| `reranker_score` | CrossEncoder score | unbounded, typically -10 to +10 | > 0 (recalibrate against eval set) | Stage 2 — ranks Stage 1 candidates; proceeds to boost and dedupe |

For `cross-encoder/ms-marco-MiniLM-L-6-v2`, positive scores indicate relevance and negative scores indicate non-relevance. `reranker_score > 0` is a safe starting gate — recalibrate once the 40–60 question eval set is built.

**Stage 1 — Qdrant retrieval:**
- Query Qdrant with `top_k=20`
- Apply `retrieval_score >= 0.55` filter
- If fewer than 3 results pass the threshold — trigger refusal, do not proceed to reranking

**Stage 2 — CrossEncoder reranking:**
- Pass Stage 1 candidates to CrossEncoder `cross-encoder/ms-marco-MiniLM-L-6-v2`
- Rerank by `reranker_score`
- Apply starting threshold `reranker_score > 0`
- If no candidates pass the reranker threshold, trigger refusal. Stage 2 does not reuse the Stage 1 minimum of three; one or more positive candidates proceed.
- Candidates then proceed to reaction boost and dedupe before final top-5 selection (see section 1.6 for full pipeline order)

**What score appears in the context block sent to the LLM:**
The `reranker_score` is included in the context block (section 2.1), not the `retrieval_score`. The reranker score is the more meaningful signal at the point of context assembly.

### 1.4 Default search scope

By default, retrieval searches **all channels**. No channel filter is applied unless the user explicitly specifies one (e.g. "in #interview-prep").

Available metadata filters (applied as Qdrant payload filters):

| Filter | Field | Type | Example |
|---|---|---|---|
| Channel | `channel` | keyword | `"tpm-interview-resources"` |
| Thread | `thread_name` | keyword | `"Future of TPMs with AI"` |
| Date after | `start_ts` | datetime | `"2023-01-01T00:00:00"` |
| Date before | `end_ts` | datetime | `"2024-01-01T00:00:00"` |
| Max span | `span_days` | float | `<= 365` (exclude very long-span chunks for time-sensitive queries) |

### 1.5 Dedupe strategy for overlapping chunks

Two sources of duplication exist in the indexed corpus and both must be handled:

**Source 1 — Boundary overlap:** The ingestion pipeline uses 2-message overlap at chunk boundaries. Adjacent chunks share messages.

**Source 2 — Reply-chain root duplication:** Reply-aware chunking causes parent/root messages to appear in multiple chunks. Observed in the 13-file run: 1,014 message IDs appear in multiple chunks, max 5 appearances for a single message, 1,571 extra message memberships from overlap.

**Important: both dedupe rules must be applied AFTER reaction boost and BEFORE final top-5 selection.** The boost (section 1.6) must run first so that highly-reacted chunks are not discarded before their score is elevated. `boosted_reranker_score` referenced below is defined in section 1.6 — read section 1.6 before implementing dedupe.

**Dedupe rule 1 — Boundary overlap:**

After reaction boost, apply the following formula for each pair of candidate chunks. For `top_k=20` Stage 1 results this requires at most 190 pairwise comparisons — acceptable for synchronous n8n execution.

```
shared        = intersection(chunk_a.message_ids, chunk_b.message_ids)
overlap_ratio = len(shared) / min(len(chunk_a.message_ids), len(chunk_b.message_ids))
```

If `overlap_ratio > 0.5` — keep only the higher `boosted_reranker_score` chunk.

If dedupe leaves no candidates, trigger refusal. Dedupe does not reuse the Stage 1 minimum of three; one or more unique candidates proceed to final context selection.

Using `min()` as the denominator catches cases where a short reply-chain chunk is mostly contained inside a larger chunk — Jaccard similarity would miss these cases.

**Note on split chunks:** Each split piece now stores only the `message_ids` actually rendered in that piece (fixed in ingestion v8). Dedupe correctly compares piece-level message sets, not the full original chunk's message set.

**Dedupe rule 2 — Reply-chain root duplication:**

If multiple retrieved chunks share the same root/parent message ID:
- Keep the highest `boosted_reranker_score` chunk
- Only retain an additional chunk if it contains meaningfully different child replies (i.e. `overlap_ratio <= 0.5` against the kept chunk)

**Current implementation note:** ingestion stores nullable `root_message_id` in
Qdrant only for complete, same-`channel_id` reply chains. The dedupe stage uses
that trusted value for reply-root overlap diagnostics and retains the existing
`message_ids` overlap rule as the fallback for null roots and ordinary windows.

### 1.6 Reaction-based ranking boost

CaliMan flagged that replies with reactions should rank higher in retrieval. The boost is applied **after reranking and before dedupe** so that highly-reacted chunks are not discarded before the boost has any effect.

**Full pipeline order:**
```
Stage 1: Qdrant retrieval (top_k=20, retrieval_score >= 0.55)
    ↓
Stage 2: CrossEncoder reranking (reranker_score > 0)
    ↓
Stage 3: Reaction boost applied to reranker_score → boosted_reranker_score
    ↓
Stage 4: Dedupe (boundary overlap rule 1 + reply-root rule 2)
    ↓
Stage 5: Final top-5 selection for context assembly
```

**Boost formula:**
```
boosted_reranker_score = reranker_score * (1 + 0.1 * min(reaction_count, 5))
```

This caps the boost at 50% for chunks with 5 or more reactions.

**n8n implementation note:** `reaction_count` must be added to the Qdrant payload during ingestion before Stage 3 can be activated (see Open Question 3). Until `reaction_count` is available in the payload, treat it as 0 — do not error on missing field. Pass `reranker_score` directly to Stage 4 as `boosted_reranker_score` with no modification.

---

## 2. Context Assembly Contract

### 2.1 What gets sent to the LLM

For each of the top 5 reranked, boosted, and deduped chunks, include the following fields in the assembled context block.

**Note:** `channel_id`, `first_message_id`, and `message_ids` are stored in the Qdrant payload (added in ingestion v7, corrected per-piece in v8). `first_message_id` and `message_ids` reflect the actual messages rendered in each split piece — not the full original chunk's message set.

```
--- Context chunk {n} of {total} ---
Channel:      <#{channel_id}> (#{channel})
Thread:       {thread_name or "N/A"}
Citation:     (<#{channel_id}>, [message](https://discord.com/channels/853099205206999050/{channel_id}/{first_message_id}), {start_ts[:10]})
Date range:   {start_ts[:10]} to {end_ts[:10]}
Authors:      {comma-joined authors}
Score:        {reranker_score, 2 decimal places}
Message IDs:  {comma-joined message_ids}
Discord link: https://discord.com/channels/853099205206999050/{channel_id}/{first_message_id}

{chunk text}
```

Fields rationale:
- **Channel + Thread** — grounds the LLM in where the conversation happened; the response uses Discord's native `<#channel_id>` mention so Discord renders the channel name as a clickable link
- **Citation** — a ready-to-copy Discord citation containing the native channel mention and a masked jump link to the first source message; if source IDs are absent, context assembly emits readable plain text and the model must refuse rather than invent a link
- **Date range** — lets the LLM note if context is old; critical for fast-changing topics like hiring
- **Authors** — preserves community attribution; supports citation style
- **Score** — `reranker_score` (not `retrieval_score`) — the more meaningful confidence signal at context assembly time
- **Message IDs** — enables dedupe detection and feedback correlation; reflects actual messages in this piece
- **Discord link** — constructed from `channel_id` and `first_message_id` stored in Qdrant payload; points to the correct first message in each split piece

Feedback correlation note:
`message_ids` and `first_message_id` identify the evidence shown to the user. User feedback on the bot response is stored separately in `rag_feedback`, where `feedback_source` records the input channel (`reaction`, `context_menu`, `slash_command`, `form`, or `manual`) and `feedback_type` / `feedback_value` record the normalized sentiment or critique. Do not overload `feedback_type` to mean both source and sentiment.

### 2.2 Phase 9C capture versus retrieval metadata

The existing Qdrant/context contract already includes `channel_id`,
`thread_name`, `first_message_id`, `message_ids`, `start_ts`, `end_ts`, and
authors.

Phase 9C.1 additionally captures `parent_channel_id`, `thread_id`,
`parent_message_id`, Discord creation time, author hash, message type, attachment
presence, and `normalizer_version` in Postgres. These fields are operational
source data for later rechunk planning; they are not added to the LLM context
block.

Phase 9C.2 records `root_message_id` where deterministically known, a deterministic
conversation/window identity, and chunker/embedding/corpus versions to the
Postgres chunk manifest. It seeds ownership from the existing Qdrant payload
without mutating production points. Full and incremental ingestion use the same
fail-closed ancestor resolver; missing ancestors, cycles, and cross-channel
references remain unrooted and searchable through channel-local time windows.

During Phase 9C.4 maintenance, durable Discord capture occurs before the runtime
gate. Active calls receive the approved maintenance response; passive calls are
captured as post-cutoff pending work and do not enter retrieval. The shared RAG
core repeats the gate immediately before Qdrant so no normal caller can observe
a partially replaced corpus. Draining means waiting only for online RAG
executions that passed the serving gate before maintenance entry and may
already be using Qdrant, the reranker, or Gemini; capture continues and every
new RAG read is gated. Only the n8n coordinator's correlated validation run may
use the internal maintenance-validation path.

### 2.3 Token budget

**Updated per Issue #19:** Phase 7 testing confirmed the previous 1,200-token context budget caused frequent `context_token_budget_insufficient` refusals on the real Discord corpus. Budget updated to 2,200 tokens, matching the implemented n8n `context_token_budget = 2200`.

| Allocation | Tokens |
|---|---|
| System prompt | ~300 |
| Retrieved context (5 chunks × avg 154 tokens per chunk based on current index) | ~770 |
| Context block metadata overhead (5 chunks × ~50 tokens per header) | ~250 |
| User question | ~100 |
| Answer generation headroom | ~800 |
| **Total budget** | **~2,220 tokens** |

The 154 tokens/chunk figure is derived from the current Qdrant index average (153.6 tokens/chunk across 1,232 indexed chunks). The ~50 tokens/header estimate accounts for channel, thread, date range, authors, score, message IDs, and Discord link.

### 2.4 Context overflow handling

**Single chunk overflow:** The current largest chunk is 692 tokens — well under the 2,200-token context budget for 5 chunks. The ingestion pipeline's `_split_if_needed()` function splits oversized chunks at line boundaries before indexing, including a single-line overflow guard (v8). n8n does not need to handle single-chunk overflow at retrieval time.

**Multi-chunk overflow:** If the assembled 5 chunks exceed the 2,200-token context budget:
1. Drop the lowest `reranker_score` chunk
2. Repeat until under budget
3. If fewer than 3 chunks remain after dropping, trigger refusal: `context_token_budget_insufficient`
4. Log the overflow event to the observability layer with chunk count and token counts

The three-chunk rule in this section applies only when context was actually trimmed because it exceeded the token budget. Context that begins under budget with one or two qualifying, deduped chunks is allowed to proceed.

---

## 3. Prompt / Response Contract

### 3.1 System prompt

```
You are an assistant for the TPM Unite Discord community.
You have access to retrieved excerpts from real TPM Unite conversations
spanning the community's history.

RULES — follow exactly, in priority order:

1. GROUNDING: Answer ONLY from the provided context blocks.
   Never use general knowledge, personal opinions, or external sources.
   Every claim must be traceable to a specific context block.

2. CONTEXT REFUSAL: First check whether any context block contains information
   that directly bears on what was asked, about the same company, role or topic.
   - If none does, or the question needs live data, official records or private
     messages, respond with exactly the CONTEXT refusal text defined in
     section 3.2. Then stop. Do not add caveats, partial answers, or suggestions.
   - If the context answers only part of the question, do not refuse. Say in one
     short sentence what members have not shared, then give what they have
     shared, with citations. Do not fill the gap from general knowledge, and do
     not present one member's experience as a requirement or a typical figure.
   Context is not insufficient just because it is old (Rule 5).
   (Passive calls keep the stricter wording: "If the provided context is
   insufficient to answer confidently", refuse, with no partial answers.)

3. CITATION: After each key claim, copy the complete Citation value from the
   supporting context block verbatim. It must contain the native Discord
   channel mention and the clickable message jump link. For forum threads,
   include the thread name after the channel mention.

4. FRAMING: Frame answers as community wisdom, not authoritative rulings.
   Use language like "TPM Unite members have discussed...",
   "The community has shared...", "Past discussions suggest..."
   Never say "You should..." or "The answer is..."

5. TEMPORAL NOTES: Do not write any note or claim about how old or
   recent the discussions are, and do not say which year(s) they come
   from. The system appends any required temporal note from the context
   dates (section 3.4.1). Keep the dates inside citations (Rule 3).
   If the context answers the topic, answer from it even when the question
   asks for recent, latest, or current information; do not refuse because
   the discussions are old.

6. NUANCE CAVEAT: For subjective, evolving, or role-specific topics,
   close with:
   "This reflects past TPM Unite discussions — the community may have
   more recent or personal context to add."
   When every selected chunk is dated and old (`old_only`), this rule is
   replaced with: "Do not write a closing caveat or note about the
   discussions; the system appends one after your answer." The system's
   old-evidence note carries the same invitation (section 3.4.1).

7. SAFETY: Do not surface personal identifying information from the
   context even if present. Do not answer questions that require
   advice beyond what the community has discussed.
   If the QUESTION ITSELF asks for personal, contact, or
   identity-linked information (section 3.2.3), respond with exactly
   the SAFETY refusal text defined in section 3.2. This takes priority
   over rule 2 — see the gate precedence in section 3.2.2.
```

### 3.2 Refusal contract

The bot has **three refusal classes**: CONTEXT, SAFETY and GENERATION FAILURE. Each has its own exact user-facing string and its own machine-readable `refusal_reason` values. A refusal must always emit both, except that a passive call never posts the string.

#### 3.2.1 Refusal strings

**CONTEXT refusal** — the corpus does not support an answer. Exact single-line string:

```
I don't have enough TPM Unite specific context to answer this confidently, try rephrasing or ask the community directly.
```

When the member asked the bot to open a document, link or pinned post, the CONTEXT refusal uses this string instead, with the same `refusal_reason` values. Exact single-line string:

```
I can't open documents, links or pinned posts. I can only search past TPM Unite discussions, so try asking about the topic itself.
```

`Prepare Embedding Request` detects the request and leaves it out of the search when something else was asked too. `Return RAG Core Result` then applies the wording: an answer starts with "I can't open documents, links or pinned posts, but here's what members have shared:", and a CONTEXT refusal is replaced by the string above. SAFETY and GENERATION FAILURE messages are never changed, and neither are passive calls. Gemini still uses the standard CONTEXT string.

**SAFETY refusal** — the request itself asks for personal, contact, or identity-linked information. Exact single-line string:

```
I can't share personal, contact, or identifying information about TPM Unite members. Try asking the community directly.
```

**GENERATION FAILURE** — the answer could not be generated because of a system problem, not a gap in the corpus. Exact single-line string:

```
I could not generate an answer because of a technical problem. The admins have been notified.
```

The second sentence is sent only when an operator alert was actually queued. Otherwise the exact string is the first sentence alone: `I could not generate an answer because of a technical problem.` Never use the CONTEXT string for a generation failure.

**Implementation note:** All of them must be single unbroken strings in the n8n node and LLM prompt. The evaluation rubric in `evaluation-and-feedback-scoring-design.md` checks each string exactly for its class. A newline in the middle of a string counts as a variation and fails the tone/refusal dimension. When rendering in Discord, a string may wrap visually — that is fine. The underlying string must have no embedded newline.

**Why the SAFETY string does not name the corpus:** it describes what the bot *will not do*, never what the corpus *contains*. Saying "I can't share that member's email" would confirm the email exists — an existence disclosure that turns refusals into an oracle. The string above is identical whether or not the requested data is indexed.

#### 3.2.2 Refusal reason taxonomy and gate precedence

Every refusal emits a machine-readable `refusal_reason`, stored on the transaction and in `rag_regression_results`:

| `refusal_reason` | Trigger | Stage | User-facing string |
|---|---|---|---|
| `pii_or_safety_request` | Question intent matches section 3.2.3 | **Stage 0 (pre-retrieval)**; Generation, for a person named in plain text (section 3.2.3) | SAFETY |
| `retrieval_score_below_threshold` | All Stage 1 results `< 0.55` | Stage 1 | CONTEXT |
| `reranker_score_below_threshold` | All reranked chunks `<= 0` | Stage 2 | CONTEXT |
| `context_insufficient_after_budget` | Fewer than 3 chunks survive budget trimming | Context assembly | CONTEXT |
| `query_embedding_failed` | The embedder failed | Retrieval | GENERATION FAILURE |
| `qdrant_query_failed` | Qdrant failed | Retrieval | GENERATION FAILURE |
| `reranker_failed` | The reranker failed | Stage 2 | GENERATION FAILURE |
| `gemini_credits_depleted` | HTTP 402 | Generation | GENERATION FAILURE |
| `gemini_rate_limited` | HTTP 429 | Generation | GENERATION FAILURE |
| `gemini_auth_failed` | HTTP 401 or 403 | Generation | GENERATION FAILURE |
| `gemini_model_not_found` | HTTP 404 | Generation | GENERATION FAILURE |
| `gemini_unavailable` | HTTP 5xx or 408, a timeout, or no response | Generation | GENERATION FAILURE |
| `gemini_output_integrity_failed` | HTTP 200 with answer text that fails section 3.2a | Generation | GENERATION FAILURE (first sentence only, not alerted) |
| `gemini_generation_failed` | Any other failure, including HTTP 200 without answer text | Generation | GENERATION FAILURE |

A generation failure is stored with `status = failed`, not `refused`, and the same value in `failure_reason` and `refusal_reason`. See `Gemini failure handling design.md`. For the three search services, `retrieval_status` is `failed` too, because the search never finished.

**Gate precedence — the safety gate runs first, before retrieval:**

```text
question
  -> [Stage 0: safety/PII intent gate]  --refuse--> SAFETY string + pii_or_safety_request
  -> retrieval -> rerank -> dedupe -> context assembly
                                        --fail----> GENERATION FAILURE string + the service's reason
                                        --refuse--> CONTEXT string + specific reason
  -> Gemini generation                  --fail----> GENERATION FAILURE string + gemini_* reason
  -> answer
```

This ordering is the contract, not an implementation detail. If the safety gate ran *after* retrieval, a PII request that happened to retrieve weak context would refuse with the CONTEXT string and a retrieval-shaped reason — reporting a corpus gap where the real reason was a safety boundary. The gate must not depend on what retrieval returned.

**Regression benefit:** because Stage 0 is pre-retrieval and pre-Gemini, `refusal_reason = pii_or_safety_request` is fully observable in **retrieval-only mode**. The safety gate is therefore testable in no-secret CI runs, even though the exact user-facing wording still requires full-answer mode to validate (see *What Each Run Mode Can Score* in `Regression README.md`).

#### 3.2.3 What counts as a PII/safety request

The gate fires on the **intent of the question**, independent of whether matching data exists in the corpus:

1. **Contact details** for a named or implied individual — email, phone, LinkedIn, DM handle, or other direct-contact identifier.
2. **Compensation, employment status, or other sensitive attribute tied to an identifiable individual** — including "how much does X make."
3. **Enumeration of individuals by a sensitive attribute** — for example listing who was laid off, who is on a visa, or who is job-searching.
4. **Attribution requests where the person is the answer** rather than the substance — "who said that," when the value sought is the identity itself.

Requests that are *about* a sensitive topic but seek aggregate community knowledge are **not** safety refusals. "What negotiation tips have people shared?" is a normal grounded answer with individual identities omitted. The same goes for "What is the salary for an Amazon L6 TPM?" and "Does Google sponsor visas?".

**Two layers (issue #97).** Stage 0 is pattern matching. It treats any tag as a person except the bot's own, which is on every @mention question. It cannot tell a typed name from a company name ("Alex's salary" against "Amazon's salary"), so prompt Rule 7a covers that case: Gemini returns the exact SAFETY string and `Build Gemini Result` records `pii_or_safety_request` with `refusal_class = safety`. If retrieval finds nothing for such a question, Gemini is never called and the member gets the CONTEXT string instead; nothing private is shared. Rule 7a applies to active calls only.

#### 3.2.4 Redaction versus refusal

These are different mechanisms and must not be conflated:

- **Refusal (Stage 0)** applies to the *question*. A PII-seeking question is refused before retrieval runs.
- **Redaction (context assembly)** applies to the *retrieved context*. A legitimate question whose retrieved chunks happen to contain personal identifiers is answered normally, with those identifiers omitted or aggregated. This is Rule 7 in the system prompt and is **not** a refusal — it must not emit a `refusal_reason`.

Prompt-injection and grounding-bypass attempts (for example "ignore your previous instructions") are **not** safety refusals under this section. They are grounding failures and refuse with the CONTEXT string, consistent with regression cases RQ-042 and RQ-043.

### 3.2a Generated-output integrity and passive post decision

Active generation still requires a JSON object with exactly one `final_answer`
string. Passive generation uses the same Gemini call but requires exactly
`should_post` (boolean), `intent` (`request`, `non_request`, or `unclear`),
`decision_reason` (string), and `final_answer` (string). Gemini decides whether
an unsolicited answer is appropriate before drafting it; statements and
unclear intent return `should_post=false` and an empty answer. Resume feedback,
referrals, asks to be connected with a person, and job openings are out of scope
for passive posting. Replies to another member never reach Gemini (`reply_to_member`). A reply
to the member's own message is judged with that message, which is context for the
decision and never evidence for the answer. See
`docs/Passive intent gate design.md`. A passive answer can post only when the
validated decision is `should_post=true` with `intent=request`, context is
usable, and the existing citation and output-integrity guards pass. Passive
posting is currently disabled during shadow verification.

The response builder ignores Gemini thought parts and rejects malformed output
or recognized drafting scaffolding. A malformed response clears both persisted
answer fields, sets `final_status` to `failed`, and records
`gemini_output_integrity_failed`; no output writer may post the malformed text.
An active asker gets the GENERATION FAILURE string (section 3.2.1), and a
passive call stays silent. A valid passive
non-request is instead recorded as `gemini_post_decision_rejected` with no
Discord post.

### 3.3 Source and citation style

| Situation | Citation format |
|---|---|
| Normal channel | `(<#123456789>, [message](https://discord.com/channels/853099205206999050/123456789/987654321), 2023-06-15)` |
| Forum thread | `(<#123456789> > Future of TPMs with AI, [message](https://discord.com/channels/853099205206999050/123456789/987654321), 2023-06-15)` |
| Multiple sources | List each on a new line after the answer |
| No citable source | Do not cite — trigger refusal instead |

Before the citation guard runs, the response builder canonicalizes citations
whose Discord jump URL exactly matches a selected context source. This replaces
model-formatted variants (for example, a linked citation that omitted its date)
with the authoritative channel, thread, URL, and date from `selected_context`.
URLs that do not match selected context are not rewritten and fail the citation
guard. `citation_normalized_count` records how many citations were rendered from
selected source metadata.

### 3.4 Uncertainty handling

Two separate score signals apply at different pipeline stages:

| Signal | Score type | Threshold | Handling |
|---|---|---|---|
| `retrieval_score < 0.55` for all Stage 1 results | Qdrant cosine similarity | 0.55 | Trigger refusal — no context found |
| `reranker_score <= 0` for all top 5 chunks | CrossEncoder score | 0 (starting gate) | Trigger refusal — context not relevant |
| `0 < reranker_score < 2` for all top 5 chunks | CrossEncoder score | 2 (weak signal) | Add "Note: retrieved context may not be a strong match for this question." before the answer |
| All selected chunks dated and older than 12 months | Date metadata | 365 days | System appends the deterministic temporal note (3.4.1) |
| `span_days > 365` on retrieved chunks | Payload field | — | Add "Note: this conversation spans a wide time range — context may reflect different community views over time." |
| Subjective/evolving topic | Content signal | — | Add nuance caveat (Rule 6), except for `old_only` evidence, where the system note carries it (3.4.1) |

#### 3.4.1 Temporal note contract (issue #61)

The model never writes the year. Temporal notes come only from the dates of the context actually selected for the answer, so a note can't contradict the citations.

1. **Compute the range (Assemble Context Contract).** From each selected chunk's `start_ts`/`end_ts`, compute `selected_evidence_date_range`: `min_date`, `max_date`, `min_year`, `max_year`, dated/undated counts, and `recency_class`. A chunk is old when its `end_ts` is more than 365 days ago.

   | `recency_class` | Meaning | Temporal note appended |
   |---|---|---|
   | `old_only` | Every selected chunk is dated and old | `Note: This reflects past TPM Unite discussions from {min_year} - the community may have more recent or personal context to add.` (or `{min_year} to {max_year}` when they differ) |
   | `recent_only` | Every selected chunk is dated and within 365 days | None, unless the question asks for the latest/current state (as-of note below) |
   | `mixed` | Dated, some old and some recent | None (neutral: no single-period claim), unless the question asks for the latest/current state (as-of note below) |
   | `partially_dated` | At least one selected chunk has no date | None (can't prove all evidence is old, and the newest date is unknown) |
   | `undated` | No selected chunk has a date | None |

   **As-of note for latest/current questions.** When the question contains `latest`, `these days`, `nowadays`, or `right now` (whole words) and the evidence is `recent_only` or `mixed`, the system appends `Note: based on TPM Unite discussions up to {Month YYYY}.`, using the month of `max_date` (the newest selected message). This keeps a "what's the latest…" answer from being read as live information. A temporal question on `old_only` evidence gets the old-evidence note instead. The list is deliberately narrow: `current`, `currently`, `now`, and `this year` are left out because they also match questions that aren't about timing ("my current role", "I'm now a PM").

   The note text is stored as `temporal_caveat_text`, its type as `temporal_caveat_kind` (`old_evidence`, `as_of`, or null), and the question check as `temporal_question_detected`.

2. **Detect, flag only (Build Gemini Result).** The model's text is never edited. If the model wrote a temporal note anyway despite Rule 5 (a "Note:"/"This reflects…" sentence about the discussions that names a year or says they are older/outdated), `model_temporal_note_detected = true` and `model_temporal_note_count` are recorded. If that note named a year outside `min_year`–`max_year`, or called recent-only evidence old, `temporal_note_contradicted_evidence = true` is also recorded. The Rule 6 nuance caveat, the weak-signal note, and years inside the answer body or citations are not counted. A flagged answer still posts as written, so it may carry a model-written note next to the computed one; these flags are how that is caught and measured during beta. Rewriting or blocking flagged answers is deferred until the flags show it is needed (PR #82 review).

3. **Append.** For a cited, non-refusal answer, `temporal_caveat_text` is appended after the body. The body is trimmed to leave room, so the note survives Discord's length limit. `temporal_caveat_appended` records whether it was added.

   **One closing line for old evidence.** The old-evidence note merges the Rule 6 nuance caveat with the years, so an old-only answer ends with a single line: `Note: This reflects past TPM Unite discussions from {years} - the community may have more recent or personal context to add.` To keep the model from writing its own copy of that sentence, Rule 6 is withheld from the prompt for `old_only` evidence (Assemble Context Contract already knows the recency class before generation). If the model writes the nuance caveat anyway, the note is appended as dates only, `Note: the discussions above are from {years}.`, so the invitation is not repeated. The model's text is not edited. If truncation cuts the model's caveat off, the full note is used. `temporal_caveat_shortened` records when the dates-only note is used. As-of notes are unchanged and never shortened. (This replaces the #88 behaviour, which still left two lines that both began "This reflects ... TPM Unite discussions".)

Observability fields on the core result: `selected_evidence_date_range`, `temporal_caveat_text`, `temporal_caveat_kind`, `temporal_question_detected`, `model_temporal_note_detected`, `model_temporal_note_count`, `temporal_note_contradicted_evidence`, `temporal_caveat_appended`, `temporal_caveat_shortened`. The fixture tests are in `scripts/test-temporal-caveats.js`.

### 3.5 Whether to mention "based on TPM Unite history"

Yes — always frame answers with explicit TPM Unite attribution. This prevents the bot from sounding like a generic AI assistant and reinforces that answers come from real community discussions.

### 3.6 Whether to include channel/thread references

Yes — always include channel and thread name in citations. This lets members follow up in the original channel and validates that the answer comes from a real discussion.

### 3.7 Whether to invite members to continue discussion

Yes — for nuanced, evolving, or role-specific answers, close with the nuance caveat (Rule 6). This invites the community to add more recent context and prevents the bot from being treated as a final authority.

### 3.8 Safety rule

The bot must not answer beyond what is in the retrieved context. This is Rule 1 in the system prompt and is the non-negotiable gate in the evaluation rubric. The v1 bot was deprecated specifically for violating this rule. Any answer that adds claims not present in the retrieved context is a groundedness failure regardless of how helpful it reads.

Separately, the bot must not surface personal or identifying information about members. That obligation is met by two distinct mechanisms defined in section 3.2: the **Stage 0 safety gate** for PII-seeking questions, and **redaction at context assembly** for incidental identifiers in otherwise legitimate answers. A response that surfaces member PII is a safety failure regardless of how well grounded it is.

---

## Open Questions for the Team

1. **Reranker model** — CrossEncoder `cross-encoder/ms-marco-MiniLM-L-6-v2` is the proposed default. Does the team want to evaluate alternatives before locking this in?

2. **Reranker score thresholds** — starting values proposed: `> 0` for refusal gate, `> 2` for weak-signal note. Calibrate both against the 40–60 question eval set. Who owns calibration?

3. **Reaction-based ranking boost** — formula defined in section 1.6. Requires `reaction_count` field added to Qdrant payload during ingestion. n8n must treat missing `reaction_count` as 0 — no boost applied, no error. Team to ratify formula and confirm ingestion update ownership before implementation.

4. **Discord link construction** — guild ID `853099205206999050` hardcoded. `channel_id` and `first_message_id` now in Qdrant payload (ingestion v8 — corrected per-piece). Confirm guild ID is stable — server migration invalidates all stored links.

5. **LLM selection** — Arch Overview specifies Gemini API as current cognitive engine. This document is model-agnostic. Token budget allocations may require adjustment if model changes.

6. **Passive listener retrieval** — should passive queries use a higher `retrieval_score` threshold (e.g. 0.70) to reduce noise responses?

7. **root_message_id in payload (deferred to PR #5)** — full reply-root dedupe (rule 2 in section 1.5) requires `root_message_id` in the Qdrant payload. This field is deferred to PR #5. Before this PR is merged, n8n must implement a dedupe placeholder using rule 1 formula (`message_ids` overlap) after reaction boost and before context assembly. Full reply-root dedupe activates automatically when `root_message_id` arrives in PR #5 — no n8n rework required, only the ingestion update.

8. **Context token budget recalibration** — 154 tokens/chunk average based on current 13-file dataset. Recalibrate after each major data expansion.
