// Runs the real node code when the embedder, Qdrant or the reranker fails:
// core workflow -> member's message, transaction metadata, alert row -> #bot-ops text.
const fs = require('fs'), assert = require('assert');
const load = file => JSON.parse(fs.readFileSync('workflows/n8n/' + file, 'utf8'));
const core = load('rag-core-execution-phase-8.json');
const intake = load('rag-intake-routing-phase-9.json');
const alerts = load('rag-incremental-operator-alerts-phase-9c5.json');
const node = (workflow, name) => workflow.nodes.find(item => item.name === name);
const CONTEXT = "I don't have enough TPM Unite specific context to answer this confidently, try rephrasing or ask the community directly.";
const FAILED = 'I could not generate an answer because of a technical problem.';
const FAILED_AND_ALERTED = FAILED + ' The admins have been notified.';

const hit = (id, score) => ({ id, score, payload: { channel: 'meta', channel_id: '1', first_message_id: String(id), message_ids: [String(id)], text: 'Message ' + id, start_ts: '2026-11-01T00:00:00Z', end_ts: '2026-11-01T00:00:00Z' } });
const ok = body => ({ statusCode: 200, body });
const HEALTHY = {
  'Embed Query': () => ok({ embedding: Array(768).fill(0.1) }),
  'Qdrant Vector Search': () => ok({ result: [hit('a', 0.9), hit('b', 0.8), hit('c', 0.7)] }),
  'CrossEncoder Rerank': () => ok({ results: ['a', 'b', 'c'].map(id => ({ id, reranker_score: 5 })) }),
  'Gemini Generation': () => ok({ candidates: [{ content: { parts: [{ text: JSON.stringify({ final_answer: 'Members have shared tips (#meta, 2026-11-01).' }) }] } }] }),
};

// Follows the real connections from Initialize Runtime State to Return RAG Core Result.
function runCore(services = {}, request = {}, { queueFails = false } = {}) {
  // The lease is granted; its own rules are tested in test-phase9c35-workflows.js.
  const runs = { 'Acquire Execution Lease': [{ lease_id: 'L', admitted: true }] }, path = [];
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    const items = (name, output, run) => {
      if (!runs[name]) throw Error('not executed: ' + name);
      return [{ json: runs[name][run ?? runs[name].length - 1] }];
    };
    const call = (code, $json, $runIndex) => new Function('$items', '$json', '$env', '$execution', '$runIndex', code)(items, $json, {}, { id: '99' }, $runIndex);
    const expression = (value, $json) => call('return (' + value.replace(/^=\{\{|\}\}$/g, '') + ')', $json, 0);
    let input = { transaction_id: 't1', user_query: 'How do I prepare for Meta?', trigger_source: 'discord_active', run_mode: 'full_answer', allow_gemini: true, allow_discord_post: true, gemini_url: 'http://gemini/models/x:go', ...request };
    let name = 'Initialize Runtime State';
    for (let steps = 0; ; steps++) {
      assert(steps < 200, 'the workflow never finished');
      const { type, parameters } = node(core, name);
      const runIndex = (runs[name] || []).length;
      let output = input, branch = 0;
      if (type.endsWith('.code')) output = call(parameters.jsCode, input, runIndex)[0].json;
      else if (type.endsWith('.if')) {
        branch = parameters.conditions.conditions.every(({ leftValue, rightValue }) => {
          const left = typeof leftValue === 'string' && leftValue.startsWith('=') ? expression(leftValue, input) : leftValue;
          return left === rightValue;
        }) ? 0 : 1;
      } else if (type.endsWith('.wait')) clock += 3000;
      else if (HEALTHY[name]) {
        const url = parameters.url.slice(1).replace(/\{\{(.*?)\}\}/g, (match, code) => call('return (' + code + ')', input, 0));
        clock += 10;
        output = (services[name] || HEALTHY[name])(runIndex, url);
      } else if (name.startsWith('Queue ')) output = queueFails ? { error: 'database down' } : { alert_id: 'alert-1' };
      (runs[name] ||= []).push(output);
      path.push(name);
      if (name === 'Return RAG Core Result') return { result: output, path, alert: decode(runs['Check Service Failure']?.[0].alert_row_b64) };
      const next = name === 'Initialize Runtime State' ? 'Restore Runtime After Lease' : core.connections[name].main[branch][0].node;
      input = output;
      name = next;
    }
  } finally {
    Date.now = realNow;
  }
}
function decode(b64) { return b64 ? JSON.parse(Buffer.from(b64, 'base64').toString()) : null; }
function savedMetadata(result) {
  const code = node(intake, 'Encode Failure Metadata').parameters.jsCode;
  return decode(new Function('$json', code)(result)[0].json.gemini_failure_metadata_b64);
}
const discordText = rows => new Function('$input', '$env', node(alerts, 'Prepare Alert Delivery').parameters.jsCode)(
  { all: () => rows.map(json => ({ json })) }, { INCREMENTAL_ALERT_WEBHOOK_URL: 'x' }).map(item => item.json.content);

const refusedConnection = () => ({ error: { message: 'connect ECONNREFUSED 10.0.0.1:8000', config: { data: 'SECRET request' } } });
const CASES = [
  ['Embed Query', 'embedder', 'query_embedding_failed', 'Embedder'],
  ['Qdrant Vector Search', 'qdrant', 'qdrant_query_failed', 'Qdrant'],
  ['CrossEncoder Rerank', 'reranker', 'reranker_failed', 'Reranker'],
];
for (const [call, service, reason, label] of CASES) {
  // Each service down: honest message, failed record, one alert, and Gemini is never called.
  const down = runCore({ [call]: refusedConnection });
  assert.equal(down.result.final_status, 'failed', service);
  assert.equal(down.result.retrieval_status, 'failed');
  assert.equal(down.result.failure_reason, reason);
  assert.equal(down.result.refusal_reason, reason);
  assert.equal(down.result.refusal_class, 'generation_failure');
  assert.equal(down.result.generation_failure_text, FAILED_AND_ALERTED);
  assert.equal(down.result.discord_response_text, '');
  assert.equal(down.path.filter(name => name === 'Queue Service Failure Alert').length, 1);
  assert(!down.path.includes('Gemini Generation'));
  assert.equal(down.alert.alert_code, reason);
  assert.equal(down.alert.severity, 'critical');
  assert.equal(down.alert.dedupe_key, `service:${service}:t1`);
  assert(!JSON.stringify(down.alert).includes('SECRET') && !JSON.stringify(down.result.service_failure_metadata).includes('SECRET'));
  const metadata = savedMetadata(down.result);
  assert.equal(metadata.service, service);
  assert.equal(metadata.service_error_code, 'ECONNREFUSED');
  assert.equal(metadata.gemini_status_code, undefined);
  const [line] = discordText([down.alert]);
  assert(line.startsWith(`[CRITICAL] ${label} failed — no response ECONNREFUSED: "connect ECONNREFUSED 10.0.0.1:8000"`), line);
  assert(line.includes('txn t1 · n8n exec 99'), line);
  assert.equal(line.includes(' tries'), service !== 'qdrant', line); // Qdrant is not retried.

  // The alert could not be queued: never claim the admins know.
  assert.equal(runCore({ [call]: refusedConnection }, {}, { queueFails: true }).result.generation_failure_text, FAILED);

  // Passive: recorded and alerted, but nothing to post.
  const passive = runCore({ [call]: refusedConnection }, { trigger_source: 'discord_passive' });
  assert.equal(passive.result.final_status, 'failed');
  assert.equal(passive.result.should_post, false);
  assert.equal(passive.result.discord_response_text, '');
  assert(passive.alert);

  // A regression run asks 48 questions but raises one alert per service.
  const keys = ['t1', 't2'].map(id => runCore({ [call]: refusedConnection }, { transaction_id: id, trigger_source: 'regression_manual', run_mode: 'retrieval_only', allow_gemini: false, regression_run_id: 'r1' }));
  assert.deepEqual(keys.map(run => run.alert.dedupe_key), [`service:${service}:regression:r1`, `service:${service}:regression:r1`]);
  assert.equal(keys[0].result.final_status, 'failed');
  assert(discordText([keys[0].alert])[0].includes('regression run r1, first failure only'));

  // An error status also counts, and a document request does not change the message.
  const error500 = runCore({ [call]: () => ({ statusCode: 500, body: { detail: 'boom @everyone' } }) }, { user_query: 'Open the pinned doc and tell me how to prepare for Meta' });
  assert.equal(error500.result.failure_reason, reason);
  assert.equal(error500.result.generation_failure_text, FAILED_AND_ALERTED);
  const [errorLine] = discordText([error500.alert]);
  assert(errorLine.includes('500: "boom') && !errorLine.includes('@everyone'), errorLine);
}

// Replies that arrive but are unusable.
const noModel = runCore({ 'CrossEncoder Rerank': () => ok({ results: [], error: 'model_not_loaded' }) });
assert.equal(noModel.result.failure_reason, 'reranker_failed');
assert.equal(noModel.alert.alert_payload.service_error_message, 'model_not_loaded');
const noVector = runCore({ 'Embed Query': () => ok({}) });
assert.equal(noVector.result.failure_reason, 'query_embedding_failed');
assert.equal(noVector.alert.alert_payload.service_error_message, 'The reply had no usable embedding');
const noCollection = runCore({ 'Qdrant Vector Search': () => ({ statusCode: 404, body: { status: { error: "Collection `x` doesn't exist!" } } }) });
assert.equal(noCollection.alert.alert_payload.service_error_message, "Collection `x` doesn't exist!");
// n8n can hand a failed node's input straight through; its "status" is the transaction's, not HTTP.
assert.equal(runCore({ 'Qdrant Vector Search': () => ({ status: 'created', transaction_id: 't1' }) }).result.failure_reason, 'qdrant_query_failed');
// Validation errors repeat the member's question, which must not reach #bot-ops.
const invalid = runCore({ 'Embed Query': () => ({ statusCode: 422, body: { detail: [{ msg: 'Field required', input: 'PRIVATE question' }] } }) });
assert.equal(invalid.alert.alert_payload.service_error_message, 'Field required');
assert(!JSON.stringify(invalid.alert).includes('PRIVATE'));

// A service that wakes up within the retry window is not a failure.
const woke = runCore({ 'CrossEncoder Rerank': run => run < 2 ? refusedConnection() : HEALTHY['CrossEncoder Rerank']() });
assert.equal(woke.result.final_status, 'answered');
assert(!woke.path.includes('Check Service Failure'));

// Real refusals keep the CONTEXT message and never alert.
const REFUSALS = {
  no_qdrant_results: { 'Qdrant Vector Search': () => ok({ result: [] }) },
  fewer_than_min_stage_1_results: { 'Qdrant Vector Search': () => ok({ result: [hit('a', 0.9), hit('b', 0.1)] }) },
  reranker_no_passing_candidates: { 'CrossEncoder Rerank': () => ok({ results: ['a', 'b', 'c'].map(id => ({ id, reranker_score: -5 })) }) },
};
for (const [reason, services] of Object.entries(REFUSALS)) {
  const refusal = runCore(services);
  assert.equal(refusal.result.final_status, 'refused', reason);
  assert.equal(refusal.result.refusal_reason, reason);
  assert.equal(refusal.result.failure_reason, null);
  assert.equal(refusal.result.discord_response_text, CONTEXT);
  assert(!refusal.alert && !refusal.path.includes('Queue Service Failure Alert'), reason);
  assert.equal(savedMetadata(refusal.result), null);
}

// Normal answers and Gemini failures work as before.
const answered = runCore();
assert.equal(answered.result.final_status, 'answered');
assert(answered.result.discord_response_text.startsWith('Members have shared tips'));
const gemini = runCore({ 'Gemini Generation': () => ({ statusCode: 503, body: { error: { status: 'UNAVAILABLE', message: 'overloaded' } } }) });
assert.equal(gemini.result.failure_reason, 'gemini_unavailable');
assert.equal(gemini.result.generation_failure_text, FAILED_AND_ALERTED);
assert(gemini.path.includes('Queue Gemini Failure Alert') && !gemini.path.includes('Queue Service Failure Alert'));
assert.equal(savedMetadata(gemini.result).gemini_status_code, 503);
assert.equal(savedMetadata(gemini.result).service, undefined);
assert(discordText([{ severity: 'critical', alert_code: 'gemini_unavailable', alert_payload: { gemini_status_code: 503 } }])[0].startsWith('[CRITICAL] Gemini unavailable — 503'));
assert.equal(discordText([{ severity: 'critical', alert_code: 'incremental_run_abandoned', attempt_id: 'a', alert_payload: {} }])[0], '[CRITICAL] Incremental ingestion incremental_run_abandoned (attempt a)');

// Repeats waiting in the same check become one line; every row is still marked as delivered.
const deliver = rows => new Function('$input', '$env', node(alerts, 'Prepare Alert Delivery').parameters.jsCode)(
  { all: () => rows.map(json => ({ json })) }, { INCREMENTAL_ALERT_WEBHOOK_URL: 'x' }).map(item => item.json);
const row = (id, minute, code, payload = {}, severity = 'critical') => ({ alert_id: id, attempt_id: null, severity, alert_code: code, created_at: `2026-12-26T20:0${minute}:00.000Z`, alert_payload: { transaction_id: 'txn-' + id, ...payload } });
const since = Date.UTC(2026, 11, 26, 20, 1) / 1000;
const outage = deliver([
  row('a3', 3, 'reranker_failed', { service: 'reranker', service_error_message: 'newest' }),
  row('a1', 1, 'reranker_failed', { service: 'reranker', service_error_message: 'oldest' }),
  row('a2', 2, 'reranker_failed', { service: 'reranker' }),
  row('b1', 1, 'gemini_unavailable', { gemini_status_code: 503 }), row('b2', 2, 'gemini_unavailable', { gemini_status_code: 503 }),
  row('c1', 1, 'reranker_failed', { service: 'reranker', fault_injection: 'S3' }),
  row('d1', 1, 'reranker_failed', { service: 'reranker', regression_run_id: 'r1' }),
  row('e1', 1, 'keep_alive_failed', { service: 'reranker' }, 'info'), row('e2', 2, 'keep_alive_failed', { service: 'reranker' }, 'info'),
  row('f1', 1, 'incremental_run_abandoned'), row('f2', 2, 'incremental_run_abandoned'),
]);
assert.deepEqual(outage.map(item => item.alert_ids.join()), ['a1,a2,a3', 'b1,b2', 'c1', 'd1', 'e1,e2', 'f1', 'f2']);
assert(outage[0].content.startsWith(`[CRITICAL] Reranker failed ×3 since <t:${since}:t> — no response: "newest"`), outage[0].content);
assert(outage[0].content.includes('latest txn txn-a3'));
assert(outage[1].content.startsWith(`[CRITICAL] Gemini unavailable ×2 since <t:${since}:t> — 503`), outage[1].content);
assert(outage[2].content.startsWith('[DRILL S3] [CRITICAL] Reranker failed — ') && !outage[2].content.includes('latest'));
assert(outage[4].content.startsWith(`[INFO] Keep-alive for reranker has failed ×2 since <t:${since}:t>. Minor`), outage[4].content);
for (const name of ['Record Alert Delivery', 'Flag Missing Alert Destination']) assert(node(alerts, name).parameters.query.includes('.alert_ids.join(",")'), name);

// Drills: only evaluator_manual may ask, and each one breaks only its own service.
const drills = { S1: 'Embed Query', S2: 'Qdrant Vector Search', S3: 'CrossEncoder Rerank' };
for (const [drill, target] of Object.entries(drills)) {
  const answer = name => (run, url) => url.startsWith('http://127.0.0.1:9') ? refusedConnection() : HEALTHY[name](run);
  const services = Object.fromEntries(Object.values(drills).map(name => [name, answer(name)]));
  const drilled = runCore(services, { fault_injection: drill, trigger_source: 'evaluator_manual' });
  assert.equal(drilled.result.failure_reason, CASES.find(([name]) => name === target)[2]);
  assert.equal(savedMetadata(drilled.result).fault_injection, drill);
  assert(discordText([drilled.alert])[0].startsWith(`[DRILL ${drill}] [CRITICAL]`));
  assert.equal(runCore(services, { fault_injection: drill }).result.final_status, 'answered');
}

for (const workflow of [core, intake, alerts]) {
  const names = new Set(workflow.nodes.map(item => item.name));
  assert(names.size === workflow.nodes.length && new Set(workflow.nodes.map(item => item.id)).size === workflow.nodes.length);
  for (const { main } of Object.values(workflow.connections)) for (const output of main) for (const edge of output || []) assert(names.has(edge.node), edge.node);
}
console.log('service failure alerts ok');
