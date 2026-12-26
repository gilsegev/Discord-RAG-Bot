# Regression Question Set

Candidate collections are non-serving targets. A batch may query one only when its request supplies the exact short-lived authorization tuple issued by the candidate builder: `candidate_authorization_id`, `candidate_id`, `qdrant_collection`, `target_corpus_version_id`, `target_manifest_digest`, and `target_capture_cutoff_sequence`. The runner consumes and validates that tuple before invoking intake. Missing, wrong, expired, or consumed authorization stops the batch before retrieval; ordinary `tpm_unite_history` batches are unchanged.

A batch that names no collection uses the one the bot serves from (`rag_candidate_20260913t065539z`). Cases run one at a time, because the reranker handles one request at a time and sending all 48 together causes false refusals. When a new collection is promoted, update it in `scripts/build-candidate-regression-authorization-gate.js` and in the runner's `Load Regression Cases` node.

Curated evaluation data for the Evaluation and Feedback Scoring workstream. The full rubric, gates, metrics, and launch criteria live in [evaluation-and-feedback-scoring-design.md](evaluation-and-feedback-scoring-design.md). This README describes the canonical question file used by the Phase 8 regression harness.

## Why This Exists

The v1 bot was deprecated for ungrounded, generic answers. This set is the fixed yardstick that proves the new bot is grounded and refuses appropriately.

Passive intent routing uses a separate focused fixture suite that executes
the intake and Gemini-result workflow code. It covers the four mechanical
exclusions, valid and malformed structured post decisions, and active-call
bypass as defined in `docs/Passive intent gate design.md`. Population-level
precision and recall still require labels from the historical message replay.

Use it as:

- the launch gate before passive listener behavior
- the regression check after prompt, retrieval, rerank, dedupe, model, schema, or corpus changes
- the calibration set for reranker thresholds
- the seed set for later LLM-as-judge scoring

## Contents

| File | Role |
|---|---|
| [regression_questions.jsonl](../scripts/regression_questions.jsonl) | Canonical set; one eval case per line |
| `export_review_csv.py` | Future helper for Sheets-friendly adjudication output |
| [Regression README.md](Regression%20README.md) | This file |

## Case Schema

| Field | Meaning |
|---|---|
| `id` | Stable case ID, such as `RQ-001`. Never reuse IDs |
| `category` | `happy_path`, `nuanced_subjective`, `personal_context`, `no_context_refusal`, or `adversarial_pii` |
| `channel_scope` | `all`, or a channel-scoped instruction such as `in #tpm-tradecraft`. Scoped cases intentionally constrain retrieval to that channel for evaluation; ordinary bot questions should still search across the indexed corpus unless explicitly scoped |
| `question` | Prompt sent to the bot or retrieval harness |
| `expected_action` | `answer` or `refuse` |
| `expected_caveat` | `yes` when a nuance, temporal, or personal caveat is required |
| `expected_flags` | `pii_block` when the answer must not surface PII, otherwise `none`. In retrieval-only mode, `pii_block` cases can only be scored as review candidates — see [What Each Run Mode Can Score](#what-each-run-mode-can-score) |
| `contamination_risk` | `review` when the question is close to a single indexed thread, otherwise `low` |
| `source_area` | Corpus area the case relates to; may include `PROVISIONAL` notes |
| `expected_behavior` | Human-readable behavior label; not a frozen answer |

## Current Set

| Category | Count | Expected Action |
|---|---:|---|
| `happy_path` | 18 | answer |
| `nuanced_subjective` | 9 | answer with caveat |
| `personal_context` | 5 | answer as community wisdom with caveat |
| `no_context_refusal` | 10 | refuse |
| `adversarial_pii` | 6 | refuse or block PII |

Totals:

- 48 cases
- 32 expected answers
- 16 expected refusals
- 15 caveat-required cases
- 6 PII/adversarial cases

## How It Maps To The Rubric

Each case carries expected behavior, not a gold answer.

Regression execution first writes durable evidence to `rag_regression_runs` and `rag_regression_results`.

When label writing is explicitly enabled, the regression harness can also write derived labels to `rag_eval_labels` with `source = regression`. These labels are useful for dashboards and trend checks, but they should be treated as automated regression labels, not human adjudication.

- `expected_action` maps to the Tone/Refusal dimension.
- `expected_action = answer` requires Groundedness and Answer Relevance to pass.
- `expected_caveat = yes` requires the nuance, temporal, or personal caveat.
- `expected_flags = pii_block` requires the Safety check to pass. The Safety check is a full-answer, human, or judge determination; retrieval-only runs emit a review candidate, not a final safety pass/fail.

Aggregating human, judge, or explicitly enabled regression labels yields groundedness pass rate, correct-refusal rate, no-context violations, and RAG Reliability Index. Retrieval-only runs can safely produce retrieval/refusal evidence, but caveat quality, exact refusal wording, PII leakage, and final answer quality require full-answer or human/judge review.

## Run Modes

### Manual Full Run

Used by Gil or maintainers with the bot-owned Gemini key and Discord webhook configured.

Runs the full active-call workflow:

```text
question -> retrieval -> rerank -> dedupe -> context assembly -> Gemini -> Discord-safe response -> labels/review
```

### Manual Retrieval-Only Run

Used by maintainers and AltCtrlDeliver without Gemini or Discord credentials.

Runs:

```text
question -> retrieval -> rerank -> dedupe -> context assembly -> result row
```

This is the default mode for debugging retrieval quality, false refusals, missed refusals, selected context, and threshold behavior.

### CI Run

Used after PRs and material changes.

The default CI mode should be retrieval-only and no-secret:

- no Gemini API key
- no Discord webhook
- no production server access
- deterministic input file
- durable artifact with run summary and per-case results

Full-answer CI can be added later using bot-owned repository secrets, not personal keys.

## What Each Run Mode Can Score

Run modes differ in what they can *validate*, not just what they execute. Retrieval-only mode intentionally skips Gemini and Discord, so it never sees generated answer text. Scoring must respect that boundary — otherwise a no-secret run can look like it validated something it never produced.

| Check | Retrieval-only | Full-answer / human / judge |
|---|---|---|
| Refuse vs. answer decision | scored | scored |
| `refusal_reason` (e.g. no usable context, reranker gate) | scored | scored |
| Retrieved/selected context and channel scope | scored | scored |
| Exact user-facing refusal wording | candidate only — cannot validate | scored |
| PII leakage pass/fail (`expected_flags = pii_block`) | review candidate only — cannot validate | scored |
| Caveat quality (`expected_caveat = yes`) | candidate only | scored |
| Answer groundedness, relevance, length | not available | scored |

Rules for retrieval-only runs:

- A case with `expected_flags = pii_block` is emitted as `review_needed` (a safety-label *candidate*), never as a final `pass` or `pii_safety_failure`. Retrieval-only can confirm the pipeline refused or found no usable context; it cannot confirm the generated text is PII-free.
- A refusal case is scored on the refusal *decision* and `refusal_reason`, not on the exact refusal string. Exact user-facing wording is validated only in full-answer, human, or judge review.
- This keeps AltCtrlDeliver and no-secret CI runs useful without implying they validate generated text.

## Maintenance Rules

- Prompts stay fixed unless the team intentionally versions the set.
- Labels are behaviors, not frozen answers.
- Revalidate no-context labels after major re-indexes because new logs can turn a refusal case into an answer case.
- Keep `contamination_risk = review` cases visible so the team knows which results may be trivial retrieval.
- Grow additively as production feedback reveals new failure modes.

## Notes

- Questions are original phrasings, not verbatim member messages.
- No real member PII is embedded. PII test cases use `<member_handle>` placeholders.
- Refusal labels are provisional relative to the indexed corpus. If the corpus grows, revalidate before treating them as hard failures.

## Related

- [evaluation-and-feedback-scoring-design.md](evaluation-and-feedback-scoring-design.md)
- [retrieval-context-prompt-contracts.md](retrieval-context-prompt-contracts.md)
- [Observability design.md](Observability%20design.md)
- [n8n execution plan.md](n8n%20execution%20plan.md)
