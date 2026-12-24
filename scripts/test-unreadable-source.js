// The bot cannot open documents, links or pinned posts. It must say so, and still answer
// whatever else was asked.
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const core = JSON.parse(fs.readFileSync('workflows/n8n/rag-core-execution-phase-8.json', 'utf8'));
const code = name => core.nodes.find(node => node.name === name).parameters.jsCode;
const TAG = '<@1528849980465479861> ';
const PREFIX = "I can't open documents, links or pinned posts, but here's what members have shared:\n\n";
const CANNOT_OPEN = "I can't open documents, links or pinned posts. I can only search past TPM Unite discussions, so try asking about the topic itself.";
const CONTEXT = "I don't have enough TPM Unite specific context to answer this confidently, try rephrasing or ask the community directly.";
const SAFETY = "I can't share personal, contact, or identifying information about TPM Unite members. Try asking the community directly.";

const prepare = (text, trigger_source = 'discord_active') => vm.runInNewContext(`(function(){${code('Prepare Embedding Request')}})()`, {
  $json: {}, $items: () => [{ json: { trigger_source, user_query: text, normalized_query: `search_query: ${text}` } }],
})[0].json;
function check(text, requested, expected) {
  const out = prepare(TAG + text);
  assert.strictEqual(out.unreadable_source_requested, requested, text);
  assert.strictEqual(out.user_query, expected);
  assert.strictEqual(out.normalized_query, `search_query: ${expected}`);
}

// The request to open something is dropped and the rest is searched.
check('what questions are being asked in Amazon loops? can you look at the pinned google doc in the <#864521395270189076> channel and give me a list of questions?', true, 'what questions are being asked in Amazon loops? give me a list of questions?');
check('can you read the pinned doc and tell me how Meta loops work?', true, 'tell me how Meta loops work?');
check('How do L6 loops work at Amazon? Please check this link https://example.com/a?b=c', true, 'How do L6 loops work at Amazon?');
check('open the spreadsheet, then tell me about Google team matching', true, 'tell me about Google team matching');
check('what is asked at Stripe and can you check the pinned doc?', true, 'what is asked at Stripe?');

// Nothing else was asked: the question is kept whole.
for (const text of [
  'can you look at the pinned google doc and give me a list of questions?',
  'summarize the attached pdf',
  "what's in the pinned doc?",
  'what does the pinned guide say?',
]) check(text, true, text);

// Questions that only mention documents are untouched.
for (const text of [
  'can you use a google doc in the Amazon interview?',
  'do you code in google docs during Meta loops?',
  'should I read the design doc before my loop?',
  'how do I write a design doc?',
  'how do I open a conversation about pay?',
  'can you check what Amazon asks in system design?',
  'what is the salary for amazon L6 TPM?',
  'do interviewers look at the resume and LinkedIn?',
  // After "and", only a clear request to the bot counts ("and can you check...").
  'Do interviewers sit and read the document during the Amazon writing round?',
  'In the Amazon writing round, do they go in and read the document before asking questions?',
  'Should I wait for the recruiter and review the documents before my loop?',
  'How do bar raisers meet and review the files after a loop?',
  'Should I click on and open the link the recruiter sent?',
  "what is a typical L7 offer at Meta? I didn't see any in the pinned post",
  'any recent L7 pay data for AWS? (Couldn’t find any in the spreadsheet)',
]) check(text, false, text);

// Passive messages are not changed.
const passive = prepare('can you look at the pinned doc?', 'discord_passive');
assert.strictEqual(passive.unreadable_source_requested, undefined);
assert.strictEqual(passive.user_query, 'can you look at the pinned doc?');

function finish(state) {
  const gemini = { trigger_source: 'discord_active', run_mode: 'full_answer', allow_gemini: true, should_generate: true, refusal_text: CONTEXT, unreadable_source_requested: true, ...state };
  return vm.runInNewContext(`(function(){${code('Return RAG Core Result')}})()`, {
    $json: {}, $items: name => { if (name === 'Build Gemini Result') return [{ json: gemini }]; throw new Error('not run'); },
  })[0].json;
}
const answer = { final_status: 'answered', gemini_response_text: 'A.', discord_response_text: 'A.' };
const refusal = { final_status: 'refused', model_refusal: true, refusal_reason: 'gemini_context_insufficient', gemini_response_text: CONTEXT, discord_response_text: CONTEXT };
assert.strictEqual(finish(answer).discord_response_text, PREFIX + 'A.');
assert.strictEqual(finish({ ...answer, unreadable_source_requested: false }).discord_response_text, 'A.');
assert.ok(PREFIX.length <= 100 && /const SAFE_RESPONSE_LENGTH = 1900;/.test(code('Build Gemini Result')), 'the prefix must fit in the reserved space');

const refused = finish(refusal);
assert.strictEqual(refused.discord_response_text, CANNOT_OPEN);
assert.strictEqual(refused.refusal_text, CANNOT_OPEN);
assert.strictEqual(refused.refusal_reason, 'gemini_context_insufficient');
assert.strictEqual(refused.final_status, 'refused');
assert.strictEqual(finish({ ...refusal, unreadable_source_requested: false }).refusal_text, CONTEXT);

// Privacy refusals and technical failures keep their own message.
const safety = finish({ ...refusal, refusal_reason: 'pii_or_safety_request', discord_response_text: SAFETY, refusal_text: SAFETY });
assert.strictEqual(safety.discord_response_text, SAFETY);
assert.strictEqual(safety.refusal_text, SAFETY);
const failed = finish({ final_status: 'failed', generation_failed: true, gemini_failure_reason: 'gemini_unavailable', discord_response_text: '' });
assert.strictEqual(failed.discord_response_text, '');
assert.match(failed.generation_failure_text, /technical problem/);

console.log('unreadable source ok');
