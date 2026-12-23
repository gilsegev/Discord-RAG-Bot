// Issue #61: temporal caveats must agree with the selected evidence dates.
// Runs the real Assemble Context Contract and Build Gemini Result node code
// against fixed evidence fixtures (mixed, recent-only, old-only, missing-date,
// and the production-derived mixed-date case).
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const workflow = JSON.parse(fs.readFileSync(
  'workflows/n8n/rag-core-execution-phase-8.json', 'utf8'
));
const assembleNode = workflow.nodes.find(candidate => candidate.name === 'Assemble Context Contract');
const geminiNode = workflow.nodes.find(candidate => candidate.name === 'Build Gemini Result');
assert(assembleNode, 'missing Assemble Context Contract node');
assert(geminiNode, 'missing Build Gemini Result node');

const DAY_MS = 24 * 60 * 60 * 1000;
function daysAgo(days) {
  return new Date(Date.now() - days * DAY_MS).toISOString();
}
const recentYear = new Date(Date.now() - 30 * DAY_MS).getUTCFullYear();

function chunk(id, startTs, endTs) {
  return {
    qdrant_point_id: id,
    rank: Number(id.replace(/\D/g, '')) || 1,
    rerank_rank: Number(id.replace(/\D/g, '')) || 1,
    reranker_score: 5,
    channel_id: '1',
    channel_name: 'tpm-interview-resources',
    first_message_id: '2',
    message_ids: [id + '-m1'],
    start_ts: startTs,
    end_ts: endTs,
    text: 'Members discussed interview loops.',
    payload: { authors: ['member'] },
  };
}

function assemble(chunks, userQuery = 'How should I prepare for the TPM interview loop?') {
  const upstream = {
    user_query: userQuery,
    should_generate: true,
    trigger_source: 'discord_active',
    context_k: 5,
    context_token_budget: 2200,
    deduped_candidates: chunks,
    candidates: chunks,
  };
  const result = vm.runInNewContext(
    `(function () { ${assembleNode.parameters.jsCode}\n})()`,
    {
      $items: name => {
        assert.strictEqual(name, 'Build Dedupe And Context Decision');
        return [{ json: upstream }];
      },
    }
  );
  return result[0].json;
}

function generate(contextState, finalAnswer) {
  const state = { ...contextState, gemini_started_ms: Date.now() - 5 };
  const response = {
    statusCode: 200,
    body: {
      candidates: [{ content: { parts: [{ text: JSON.stringify({ final_answer: finalAnswer }) }] } }],
      usageMetadata: {},
    },
  };
  const result = vm.runInNewContext(
    `(function () { ${geminiNode.parameters.jsCode}\n})()`,
    {
      $json: response,
      $items: name => {
        assert.strictEqual(name, 'Prepare Gemini Request');
        return [{ json: state }];
      },
    }
  );
  return result[0].json;
}

const OLD_NOTE_PATTERN = /Note: This reflects past TPM Unite discussions from/;

// Prompt no longer asks Gemini to write a dated note.
const promptCheck = assemble([chunk('c1', '2023-02-01T00:00:00Z', '2023-02-03T00:00:00Z')]);
assert(!promptCheck.prompt.includes('{year}'), 'prompt must not ask the model to fill in a year');
assert(promptCheck.prompt.includes('5. TEMPORAL NOTES: Do not write any note'));
assert(!promptCheck.prompt.includes('Include the temporal honesty note'));
// Old evidence is still enough to answer a "recent/latest" question (Dec 14 2026: the bot refused
// "can you share any recent interview loops information about Amazon?" with only 2022 evidence,
// but answered the same topic without "recent").
assert(promptCheck.prompt.includes('Context is not insufficient just because it is old (Rule 5).'));
assert(promptCheck.prompt.includes('answer from it even when the question asks for recent, latest, or current information; do not refuse because the discussions are old.'));
assert(promptCheck.prompt.indexOf('Context is not insufficient just because it is old') < promptCheck.prompt.indexOf('3. CITATION'), 'the clarification sits in Rule 2, where the refusal decision is made');
// The clarification must not tell the model to write the age itself (Rule 5 still forbids that).
assert(promptCheck.prompt.includes('5. TEMPORAL NOTES: Do not write any note'));

// 1. Recent-only evidence: no "old discussion" caveat, even if the model writes one.
const recent = assemble([
  chunk('c1', daysAgo(40), daysAgo(30)),
  chunk('c2', daysAgo(20), daysAgo(10)),
]);
assert.strictEqual(recent.selected_evidence_date_range.recency_class, 'recent_only');
assert.strictEqual(recent.temporal_caveat_text, '');
assert.strictEqual(recent.temporal_honesty_required, false);
assert(recent.prompt.includes('6. NUANCE CAVEAT: For subjective, evolving, or role-specific topics, close with:'), 'recent-only prompt keeps Rule 6');
const recentClean = generate(recent, `Members describe a four-round loop (#tpm-interview-resources, ${recentYear}-01-15).`);
assert(!OLD_NOTE_PATTERN.test(recentClean.discord_response_text), 'recent-only answer must not get an old-discussion note');
assert.strictEqual(recentClean.temporal_caveat_appended, false);
assert.strictEqual(recentClean.model_temporal_note_detected, false);
// Model wrote a wrong note anyway: flagged, text left untouched (flag-only guard).
const recentModelNote = `Members describe a four-round loop (#tpm-interview-resources, ${recentYear}-01-15).\n\nNote: this reflects TPM Unite discussions from 2023 - the community may have more recent context.`;
const recentAnswer = generate(recent, recentModelNote);
assert.strictEqual(recentAnswer.final_status, 'answered');
assert.strictEqual(recentAnswer.discord_response_text, recentModelNote, 'guard must never edit the model text');
assert.strictEqual(recentAnswer.model_temporal_note_detected, true);
assert.strictEqual(recentAnswer.model_temporal_note_count, 1);
assert.strictEqual(recentAnswer.temporal_note_contradicted_evidence, true);
assert.strictEqual(recentAnswer.temporal_caveat_appended, false);

// 2. Old-only evidence: the dated caveat is appended deterministically with the real years.
const old = assemble([
  chunk('c1', '2022-11-01T00:00:00Z', '2022-11-04T00:00:00Z'),
  chunk('c2', '2023-03-01T00:00:00Z', '2023-03-02T00:00:00Z'),
]);
assert.strictEqual(old.selected_evidence_date_range.recency_class, 'old_only');
assert.strictEqual(old.selected_evidence_date_range.min_year, 2022);
assert.strictEqual(old.selected_evidence_date_range.max_year, 2023);
assert.strictEqual(old.temporal_caveat_text, 'Note: This reflects past TPM Unite discussions from 2022 to 2023 - the community may have more recent or personal context to add.');
// Rule 6 is withheld from the prompt when the system appends the merged old-evidence
// note, so the model does not write its own copy of the same sentence.
const RULE6_STANDARD = '6. NUANCE CAVEAT: For subjective, evolving, or role-specific topics, close with:';
const RULE6_WITHHELD = '6. NUANCE CAVEAT: Do not write a closing caveat or note about the discussions; the system appends one after your answer.';
assert(old.prompt.includes(RULE6_WITHHELD), 'old-only prompt withholds Rule 6');
assert(!old.prompt.includes(RULE6_STANDARD), 'old-only prompt must not ask for the nuance caveat');
assert(old.prompt.indexOf(RULE6_WITHHELD) < old.prompt.indexOf('7. SAFETY'), 'rule numbering stays in order');
const oldBody = 'Members describe a four-round loop (#tpm-interview-resources, 2023-03-01).';
const oldAnswer = generate(old, oldBody);
assert.strictEqual(oldAnswer.discord_response_text, oldBody + '\n\n' + old.temporal_caveat_text);
assert.strictEqual(oldAnswer.temporal_caveat_appended, true);
assert.strictEqual(oldAnswer.model_temporal_note_detected, false);
assert.strictEqual(oldAnswer.temporal_note_contradicted_evidence, false);
// Model wrote its own (wrong-year) note: kept as written, computed note still appended, both flagged.
const oldWrongYearText = oldBody + ' Note: this reflects TPM Unite discussions from 2019 - the community may have more recent context.';
const oldWrongYear = generate(old, oldWrongYearText);
assert.strictEqual(oldWrongYear.discord_response_text, oldWrongYearText + '\n\n' + old.temporal_caveat_text);
assert.strictEqual(oldWrongYear.model_temporal_note_detected, true);
assert.strictEqual(oldWrongYear.temporal_note_contradicted_evidence, true);
// Single-year old evidence.
const oldSingle = assemble([chunk('c1', '2023-02-01T00:00:00Z', '2023-02-03T00:00:00Z')]);
assert.strictEqual(oldSingle.temporal_caveat_text, 'Note: This reflects past TPM Unite discussions from 2023 - the community may have more recent or personal context to add.');

// 3. Production-derived mixed case: cited 2025 and 2026 material, model claimed 2023.
const mixed = assemble([
  chunk('c1', '2023-06-01T00:00:00Z', '2023-06-02T00:00:00Z'),
  chunk('c2', '2025-04-01T00:00:00Z', '2025-04-03T00:00:00Z'),
  chunk('c3', daysAgo(20), daysAgo(15)),
]);
assert.strictEqual(mixed.selected_evidence_date_range.recency_class, 'mixed');
assert.strictEqual(mixed.temporal_caveat_text, '');
const mixedBody = `Members say the loop now includes a system design round (#tpm-interview-resources, 2025-04-01), and recent posts confirm it (#tpm-interview-resources, ${recentYear}-02-10).`;
const mixedClean = generate(mixed, mixedBody);
assert.strictEqual(mixedClean.discord_response_text, mixedBody, 'mixed evidence gets no single-period note');
assert.strictEqual(mixedClean.model_temporal_note_detected, false);
const mixedModelNote = mixedBody + '\n\nNote: this reflects TPM Unite discussions from 2023 - the community may have more recent context.';
const mixedAnswer = generate(mixed, mixedModelNote);
assert.strictEqual(mixedAnswer.discord_response_text, mixedModelNote, 'guard must never edit the model text');
assert.strictEqual(mixedAnswer.model_temporal_note_detected, true);
assert.strictEqual(mixedAnswer.temporal_note_contradicted_evidence, false, '2023 is inside the selected range: detected, not a range contradiction');
// Mixed answer that discusses years in content keeps that content.
const contentYears = 'In 2023 members described three rounds (#tpm-interview-resources, 2023-06-01); by 2025 it was four (#tpm-interview-resources, 2025-04-01).';
assert.strictEqual(generate(mixed, contentYears).discord_response_text, contentYears);

// 4. Missing-date evidence: never claim the evidence is old.
const undated = assemble([chunk('c1', null, null), chunk('c2', null, null)]);
assert.strictEqual(undated.selected_evidence_date_range.recency_class, 'undated');
assert.strictEqual(undated.temporal_caveat_text, '');
const partial = assemble([
  chunk('c1', '2022-01-01T00:00:00Z', '2022-01-02T00:00:00Z'),
  chunk('c2', null, null),
]);
assert.strictEqual(partial.selected_evidence_date_range.recency_class, 'partially_dated');
assert.strictEqual(partial.temporal_caveat_text, '');
const partialAnswer = generate(partial, 'Members describe a four-round loop (#tpm-interview-resources, 2022-01-01).');
assert.strictEqual(partialAnswer.temporal_caveat_appended, false);

// 5. "Latest/current" questions get an as-of note from the newest selected date.
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function monthYear(iso) {
  const d = new Date(iso);
  return MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
}
const latestQuestion = 'What does the latest interview process for NVIDIA look like?';
const newestRecent = daysAgo(10);
const recentChunks = [chunk('c1', daysAgo(40), daysAgo(30)), chunk('c2', daysAgo(20), newestRecent)];
const asOfRecent = assemble(recentChunks, latestQuestion);
assert.strictEqual(asOfRecent.temporal_question_detected, true);
assert.strictEqual(asOfRecent.temporal_caveat_kind, 'as_of');
assert.strictEqual(asOfRecent.temporal_caveat_text, 'Note: based on TPM Unite discussions up to ' + monthYear(newestRecent) + '.');
const asOfBody = `Members describe a four-round loop (#tpm-interview-resources, ${recentYear}-01-15).`;
assert.strictEqual(generate(asOfRecent, asOfBody).discord_response_text, asOfBody + '\n\n' + asOfRecent.temporal_caveat_text);
// Model's own as-of note: kept, computed note appended, double note flagged.
const asOfDupText = asOfBody + ` Note: this is based on discussions up to ${recentYear}.`;
const asOfDup = generate(asOfRecent, asOfDupText);
assert.strictEqual(asOfDup.discord_response_text, asOfDupText + '\n\n' + asOfRecent.temporal_caveat_text);
assert.strictEqual(asOfDup.model_temporal_note_detected, true);
assert.strictEqual(asOfDup.temporal_note_contradicted_evidence, false);
// Mixed evidence: as-of uses the newest date, never the oldest.
const asOfMixed = assemble(mixed.selected_context.map(c => ({ ...c })), 'What does the Meta TPM loop look like right now?');
assert.strictEqual(asOfMixed.temporal_caveat_kind, 'as_of');
assert.strictEqual(asOfMixed.temporal_caveat_text, 'Note: based on TPM Unite discussions up to ' + monthYear(asOfMixed.selected_evidence_date_range.max_date + 'T00:00:00Z') + '.');
assert(!asOfMixed.temporal_caveat_text.includes('2023'));
// Old-only evidence for a "latest" question keeps the old-evidence note.
const latestOld = assemble([chunk('c1', '2023-02-01T00:00:00Z', '2023-02-03T00:00:00Z')], latestQuestion);
assert.strictEqual(latestOld.temporal_caveat_kind, 'old_evidence');
assert.strictEqual(latestOld.temporal_caveat_text, 'Note: This reflects past TPM Unite discussions from 2023 - the community may have more recent or personal context to add.');
// Partially dated evidence: newest date unknown, so no as-of claim.
const latestPartial = assemble([chunk('c1', daysAgo(20), daysAgo(10)), chunk('c2', null, null)], latestQuestion);
assert.strictEqual(latestPartial.temporal_caveat_kind, null);
assert.strictEqual(latestPartial.temporal_caveat_text, '');
// Non-temporal question on recent evidence: no note. "know" must not match "now".
assert.strictEqual(assemble(recentChunks).temporal_caveat_text, '');
const knowQuestion = assemble(recentChunks, 'Do you know how to prepare for a TPM loop?');
assert.strictEqual(knowQuestion.temporal_question_detected, false);
assert.strictEqual(knowQuestion.temporal_caveat_text, '');
for (const q of ['What are interviews like these days?', 'What do loops look like nowadays?', 'Who is hiring TPMs right now?', 'Latest news on the Shopify loop?']) {
  assert.strictEqual(assemble(recentChunks, q).temporal_caveat_kind, 'as_of', q);
}
// Non-timing uses of current/now/this year must not trigger (PR #82 review).
for (const q of ['How do I explain my current role in a TPM interview?', "I'm now a PM, how do I move to TPM?", 'I am currently prepping for Meta, any tips?', 'I want to switch to TPM this year, where do I start?']) {
  const r = assemble(recentChunks, q);
  assert.strictEqual(r.temporal_question_detected, false, q);
  assert.strictEqual(r.temporal_caveat_text, '', q);
}

// Detection ignores non-temporal caveats.
const nuance = 'This reflects past TPM Unite discussions - the community may have more recent or personal context to add.';
const weak = 'Note: retrieved context may not be a strong match for this question.';
const kept = `${weak}\n\nMembers describe a four-round loop (#tpm-interview-resources, ${recentYear}-01-15).\n\n${nuance}`;
const keptAnswer = generate(recent, kept);
assert.strictEqual(keptAnswer.discord_response_text, kept);
assert.strictEqual(keptAnswer.model_temporal_note_detected, false, 'nuance and weak-signal notes are not temporal notes');

// Refusals and uncited answers never get the caveat.
const oldRefusal = generate(old, old.refusal_text);
assert.strictEqual(oldRefusal.discord_response_text, old.refusal_text);
assert.strictEqual(oldRefusal.temporal_caveat_appended, false);
const oldUncited = generate(old, 'Members describe a four-round loop.');
assert.strictEqual(oldUncited.discord_response_text, old.refusal_text);
assert.strictEqual(oldUncited.temporal_caveat_appended, false);

// Caveat survives Discord truncation of a long answer.
const longBody = ('Members describe a detailed loop (#tpm-interview-resources, 2023-03-01). ').repeat(40);
const longAnswer = generate(old, longBody);
assert(longAnswer.discord_response_text.endsWith(old.temporal_caveat_text));
assert(longAnswer.discord_response_text.length <= 1900);

// The merged note (Dec 21 2026): one closing line with the years and the Rule 6
// invitation, instead of the model's caveat plus a separate dated note. Expected
// output for the Amazon interview-loop question, word for word.
const merged = generate(old, oldBody);
assert(merged.discord_response_text.endsWith('\n\nNote: This reflects past TPM Unite discussions from 2022 to 2023 - the community may have more recent or personal context to add.'));
assert.strictEqual((merged.discord_response_text.match(/This reflects past TPM Unite discussions/g) || []).length, 1, 'the sentence appears once');
assert.strictEqual(merged.temporal_caveat_shortened, false);
// Fallback: if the model writes the nuance caveat anyway, the system note shrinks to the
// dates only, so the invitation is not repeated. The model's text is still not edited.
const nuanceAnswer = `${oldBody}\n\n${nuance}`;
const deduped = generate(old, nuanceAnswer);
const shortOldNote = 'Note: the discussions above are from 2022 to 2023.';
assert.strictEqual(deduped.discord_response_text, `${nuanceAnswer}\n\n${shortOldNote}`);
assert.strictEqual(deduped.temporal_caveat_appended, true);
assert.strictEqual(deduped.temporal_caveat_shortened, true);
assert.strictEqual((deduped.discord_response_text.match(/more recent/g) || []).length, 1, 'the "more recent" invitation appears once');
assert.strictEqual(deduped.model_temporal_note_detected, false);
// Without the nuance caveat, the full old-evidence note is kept.
const plainOld = generate(old, oldBody);
assert(plainOld.discord_response_text.endsWith(old.temporal_caveat_text));
assert.strictEqual(plainOld.temporal_caveat_shortened, false);
// As-of notes have no such tail and are never shortened.
const asOfNuance = generate(asOfRecent, `Members describe a four-round loop (#tpm-interview-resources, ${recentYear}-01-15).\n\n${nuance}`);
assert(asOfNuance.discord_response_text.endsWith(asOfRecent.temporal_caveat_text));
assert.strictEqual(asOfNuance.temporal_caveat_shortened, false);
// If truncation cuts the nuance caveat off, the full note comes back so the invitation isn't lost.
const longNuance = generate(old, longBody + '\n\n' + nuance);
assert.strictEqual((longNuance.discord_response_text.match(/more recent or personal context/g) || []).length, 1, 'only the full note carries the invitation');
assert(longNuance.discord_response_text.endsWith(old.temporal_caveat_text));
assert.strictEqual(longNuance.temporal_caveat_shortened, false);
assert(longNuance.discord_response_text.length <= 1900);
// Refusals never get a note, shortened or not.
assert.strictEqual(generate(old, old.refusal_text).temporal_caveat_shortened, false);

console.log('temporal caveat checks passed');
