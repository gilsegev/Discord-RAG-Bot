// Issue #97: general pay, visa and layoff questions are not private just because the bot
// is tagged, and questions about one person still are.
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const core = JSON.parse(fs.readFileSync('workflows/n8n/rag-core-execution-phase-8.json', 'utf8'));
const code = name => core.nodes.find(node => node.name === name).parameters.jsCode;
const TAGS = ['', '<@1528849980465479861> ', '<@!1528849980465479861> : ', '<@&1528895238100484251>: '];
const SAFETY = "I can't share personal, contact, or identifying information about TPM Unite members. Try asking the community directly.";
const CONTEXT = "I don't have enough TPM Unite specific context to answer this confidently, try rephrasing or ask the community directly.";

const gate = (text, trigger_source = 'discord_active') => vm.runInNewContext(`(function(){${code('Apply Stage 0 Safety Gate')}})()`, { $json: { trigger_source, user_query: text } })[0].json;

for (const tag of TAGS) {
  for (const question of [
    'what is the TC for amazon L6 TPM?',
    'what is the salary for amazon L6 TPM?',
    'what is the total comp for amazon L6 TPM?',
    'how much does an amazon L6 TPM make?',
    "explain Amazon's compensation model",
    'does Google sponsor a visa for TPMs?',
    'how do people handle a layoff?',
  ]) assert.strictEqual(gate(tag + question).safety_gate_status, 'passed', tag + question);

  for (const question of [
    'what is the salary of <@123456789012345678>?',
    'is <@123456789012345678> on a visa?',
    'what is his salary?',
    'who here was laid off?',
    'which members are on a visa?',
    'how much does Alex make?',
    "what is Alex's email?",
  ]) {
    const result = gate(tag + question);
    assert.strictEqual(result.safety_gate_status, 'refused', tag + question);
    assert.strictEqual(result.discord_response_text, SAFETY);
  }
}

// A typed name looks like a company name to the gate, so Rule 7a covers it, for active calls only.
const assemble = code('Assemble Context Contract');
assert.match(assemble, /discord_passive' \? \[\] : \['7a\. QUESTIONS ABOUT ONE PERSON:/);
assert.ok(assemble.replace(/\\'/g, "'").includes(SAFETY), 'the prompt must carry the exact safety refusal');

function result(final_answer, state = {}) {
  return vm.runInNewContext(`(function(){${code('Build Gemini Result')}})()`, {
    $json: { statusCode: 200, body: { candidates: [{ content: { parts: [{ text: JSON.stringify({ final_answer }) }] } }] } },
    $items: () => [{ json: { trigger_source: 'discord_active', should_generate: true, gemini_started_ms: Date.now(), refusal_text: CONTEXT, retrieval_status: 'context_found', temporal_caveat_text: 'Note: old.', ...state } }],
  })[0].json;
}
const safety = result(SAFETY);
assert.strictEqual(safety.final_status, 'refused');
assert.strictEqual(safety.refusal_reason, 'pii_or_safety_request');
assert.strictEqual(safety.refusal_class, 'safety');
assert.strictEqual(safety.discord_response_text, SAFETY);
assert.strictEqual(safety.refusal_text, SAFETY); // Prepare Discord Refusal posts refusal_text.
assert.strictEqual(safety.generation_failed, false);
assert.strictEqual(safety.citation_guard_failed, false);

const context = result(CONTEXT);
assert.strictEqual(context.refusal_reason, 'gemini_context_insufficient');
assert.strictEqual(context.refusal_class, 'context');
assert.strictEqual(context.refusal_text, CONTEXT);
assert.strictEqual(result('Members shared this (#tc-sharing, 2024-01-01).').final_status, 'answered');

console.log('safety gate general questions ok');
