// A dollar amount in member text must not break the SQL the Postgres nodes run.
// n8n (2.23.4) pastes each {{ }} value into the query with String.replace, which reads $$ and $' as patterns.
// pg-promise then reads $1 to $100000 as query parameters and throws on anything larger, such as $210000.
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const load = file => JSON.parse(fs.readFileSync(`workflows/n8n/${file}.json`, 'utf8'));
const core = load('rag-core-execution-phase-8');
const intake = load('rag-intake-routing-phase-9');
const params = (flow, name) => flow.nodes.find(node => node.name === name).parameters;

// The two substitution steps, as n8n and pg-promise do them.
function render(query, json, items = {}) {
  const context = { $json: json, $execution: { id: '1' }, $items: name => [{ json: items[name] || {} }] };
  for (const part of query.match(/{{[\s\S]*?}}/g) || []) {
    query = query.replace(part, String(vm.runInNewContext(`(${part.slice(2, -2)})`, context)));
  }
  return query.replace(/\$([1-9][0-9]{0,16}(?![0-9]))/g, (match, index) => {
    if (Number(index) > 100000) throw new RangeError(`Variable $${index} exceeds supported maximum of $100000`);
    return match;
  });
}
// What Postgres would read from the string literals in the query.
function literals(sql) {
  const found = [];
  sql.replace(/'(?:[^']|'')*'(?:\|\|chr\(36\)\|\|'(?:[^']|'')*')*/g, match => {
    found.push(match.split("'||chr(36)||'").map(part => part.replace(/^'|'$/g, '')).join('$').replace(/''/g, "'"));
    return '';
  });
  return found;
}

// Made-up messages. The first uses the format that crashed the bot on Dec 24.
const TEXTS = [
  'Example offer: Base: $234567 Equity:$456789 Bonus:15% Sign-on($50000)',
  'a $123,456 sign on, $150K-$170K base, $1 and $5',
  "$$$ is good, it's all US$'s and $& and $` and $",
  '$234567',
  "quote '$5' and backslash \\$300000",
  'no dollars here',
];

for (const text of TEXTS) {
  const check = (name, json, count) => {
    const sql = render(params(intake, name).query, json);
    assert.ok(!sql.includes('$'), `${name}: a $ reached the SQL`);
    assert.strictEqual(literals(sql).filter(value => value === text).length, count, `${name}: text changed: ${text}`);
  };
  check('Create Transaction', { user_query: text, channel_name: text, should_run_rag: true }, 2);
  check('Update Transaction Started', { normalized_query: text }, 1);
  check('Finalize Posted Transaction', { run_mode: 'full_answer', gemini_response_text: text, discord_response_text: text, post_intent: text, post_decision_reason: text }, 5);
  check('Capture Discord Message', { capture_normalized_content: text, channel_name: text, parent_channel_name: text, thread_name: text, author_display_name: text }, 5);

  for (const name of ['Log Routed Event', 'Log Ignored Event']) {
    const sql = render(params(intake, name).query, {}, { 'Set Intake Active Call': { passive_intent_evidence: [text] } });
    assert.ok(!sql.includes('$'), `${name}: a $ reached the SQL`);
    assert.ok(literals(sql).some(value => value.startsWith('[') && JSON.parse(value)[0] === text), `${name}: text changed: ${text}`);
  }

  // Core: search results are saved as one JSON value.
  const candidate = { qdrant_point_id: 'p1', rank: 1, rerank_rank: 1, rank_after_dedupe: 1, reranker_score: 5, retrieval_score: 0.8, dedupe_status: 'kept', channel_id: '1', channel_name: 'tc-sharing', first_message_id: '2', message_ids: ['2'], start_ts: '2026-02-20T00:00:00Z', end_ts: '2026-02-20T00:00:00Z', text, payload: { text, authors: ['a'] } };
  const state = { transaction_id: 't1', trigger_source: 'discord_active', user_query: text, should_generate: true, candidates: [candidate], reranked_candidates: [candidate], deduped_candidates: [candidate] };
  const out = vm.runInNewContext(`(function(){${params(core, 'Assemble Context Contract').jsCode}})()`, { $items: () => [{ json: state }], $json: state })[0].json;
  const sql = render(params(core, 'Store Retrieval Results').query, out);
  assert.ok(!sql.includes('$'), 'Store Retrieval Results: a $ reached the SQL');
  const rows = JSON.parse(literals(sql).find(value => value.startsWith('[')));
  assert.strictEqual(rows[0].payload.text, text);
  // Gemini still sees the original text.
  assert.ok(out.prompt.includes(text));
}

console.log('dollar amounts sql ok');
