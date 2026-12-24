// Rule 2: tagged questions may get a partial answer, unprompted (passive) replies may not.
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const core = JSON.parse(fs.readFileSync('workflows/n8n/rag-core-execution-phase-8.json', 'utf8'));
const code = core.nodes.find(node => node.name === 'Assemble Context Contract').parameters.jsCode;
const REFUSAL = "I don't have enough TPM Unite specific context to answer this confidently, try rephrasing or ask the community directly.";

// Evaluate only the systemPrompt array, so the test reads the text Gemini would get.
const source = code.match(/const systemPrompt = \[[\s\S]*?\]\.join\('\\n'\);/)[0];
// The passive rules are defined outside the array and have their own tests.
const PASSIVE_RULES = ['0. PASSIVE POST DECISION: (stub)'];
const rule2 = trigger_source => {
  const prompt = vm.runInNewContext(`(function(){${source} return systemPrompt;})()`, {
    state: { trigger_source }, refusalText: REFUSAL, temporalCaveat: { kind: null }, PASSIVE_RULES,
  });
  assert.strictEqual(prompt.split('\n2. CONTEXT REFUSAL:').length, 2, 'exactly one Rule 2');
  return prompt.slice(prompt.indexOf('2. CONTEXT REFUSAL:'), prompt.indexOf('\n3. CITATION:'));
};

assert.strictEqual(rule2('discord_active'), [
  '2. CONTEXT REFUSAL: First check whether any context block contains information that directly bears on what was asked, about the same company, role or topic.',
  `   - If none does, or the question needs live data, official records or private messages, respond with exactly: "${REFUSAL}" Then stop. Do not add caveats, partial answers, or suggestions.`,
  "   - If the context answers only part of the question, do not refuse. Say in one short sentence what members have not shared, then give what they have shared, with citations. Do not fill the gap from general knowledge, and do not present one member's experience as a requirement or a typical figure.",
  '   Context is not insufficient just because it is old (Rule 5).',
].join('\n'));
assert.strictEqual(rule2('discord_passive'),
  `2. CONTEXT REFUSAL: If the provided context is insufficient to answer confidently, respond with exactly: "${REFUSAL}" Then stop. Do not add caveats, partial answers, or suggestions. Context is not insufficient just because it is old (Rule 5).`);

console.log('partial answer rule ok');
