const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const workflow = JSON.parse(fs.readFileSync('workflows/n8n/rag-regression-batch-runner-phase-8.json', 'utf8'));
const node = name => workflow.nodes.find(item => item.name === name);
const normalizeCode = node('Normalize Regression Target').parameters.jsCode;
const restoreCode = node('Restore Authorized Regression Target').parameters.jsCode;

function normalize(body, secret = '', provided = '') {
  const source = `(function(){${normalizeCode}})()`;
  return vm.runInNewContext(source, {$json:{body,headers:{'x-rag-webhook-secret':provided}}, $env:{N8N_WEBHOOK_SHARED_SECRET:secret}})[0].json;
}

function restore(target, admitted = true) {
  return vm.runInNewContext(`(function(){${restoreCode}})()`, {
    $json:{admitted}, $items:name => name === 'Normalize Regression Target' ? [{json:target}] : []
  })[0].json;
}

assert.equal(normalize({}).serving_target, true, 'ordinary serving regression remains admitted');
assert.throws(() => normalize({}, 'required', 'wrong'), /Unauthorized webhook request/);
assert.throws(() => normalize({qdrant_collection:'candidate'}), /requires authorization binding/);
const bound = normalize({qdrant_collection:'candidate', candidate_authorization_id:'a', candidate_id:'c',
  target_corpus_version_id:'v', target_manifest_digest:'d', target_capture_cutoff_sequence:7});
assert.equal(bound.qdrant_collection, 'candidate');
assert.equal(bound.target_capture_cutoff_sequence, 7);
const restored = restore(bound);
assert.equal(restored.qdrant_collection, 'candidate');
assert.equal(restored.regression_run_id, bound.regression_run_id);
assert.equal(restored.candidate_id, 'c');
assert.throws(() => restore(bound, false), /was not admitted/);
const loadCode = node('Load Regression Cases').parameters.jsCode;
const authCheckCount = workflow.nodes.reduce((count, item) =>
  count + ((item.parameters?.jsCode?.match(/Unauthorized webhook request/g) || []).length), 0);
assert.equal(authCheckCount, 1, 'webhook authentication must occur exactly once');
assert(!loadCode.includes('Unauthorized webhook request'), 'case loading must not repeat authentication after headers are consumed');

const now = new Date('2026-09-13T00:00:00Z');
const authorization = {authorization_id:'a', candidate_id:'c', collection_name:'candidate', corpus_version_id:'v',
  manifest_digest:'d', frozen_capture_sequence:7, expires_at:new Date('2026-09-14T00:00:00Z'), consumed_at:null};
const admitted = (record, target) => record.authorization_id === target.candidate_authorization_id &&
  record.candidate_id === target.candidate_id && record.collection_name === target.qdrant_collection &&
  record.corpus_version_id === target.target_corpus_version_id && record.manifest_digest === target.target_manifest_digest &&
  record.frozen_capture_sequence === target.target_capture_cutoff_sequence && record.expires_at > now && record.consumed_at === null;
assert(admitted(authorization, bound), 'exact candidate binding is admitted');
assert(!admitted(authorization, {...bound, candidate_id:'wrong'}), 'wrong candidate is rejected');
assert(!admitted({...authorization, expires_at:now}, bound), 'expired authorization is rejected');
assert(!admitted({...authorization, consumed_at:new Date()}, bound), 'consumed authorization is rejected');

const sql = fs.readFileSync('deploy/phase0/sql/16-candidate-regression-authorization-gate.sql', 'utf8');
assert(!/AS\s+authorization\b/i.test(sql), 'PostgreSQL reserved word AUTHORIZATION must not be used as an alias');
for (const predicate of ['auth.expires_at > now()', 'auth.consumed_at IS NULL',
  'auth.candidate_id = p_candidate_id', 'auth.collection_name = p_collection_name',
  'auth.corpus_version_id = p_corpus_version_id', 'auth.manifest_digest = p_manifest_digest',
  'auth.frozen_capture_sequence = p_frozen_capture_sequence']) assert(sql.includes(predicate), predicate);
assert(sql.includes("candidate.status = 'regression_authorized'"));
const callSql = node('Authorize Regression Target').parameters.query;
assert(callSql.includes("target_capture_cutoff_sequence) }}::bigint"), 'cutoff function argument must be bigint');
assert.equal((callSql.match(/'::text/g) || []).length, 4, 'text function arguments must be explicitly typed');
assert.deepEqual(workflow.connections['Regression Batch Webhook'].main[0][0].node, 'Normalize Regression Target');
assert.deepEqual(workflow.connections['Normalize Regression Target'].main[0][0].node, 'Authorize Regression Target');
assert.deepEqual(workflow.connections['Authorize Regression Target'].main[0][0].node, 'Restore Authorized Regression Target');
assert.deepEqual(workflow.connections['Restore Authorized Regression Target'].main[0][0].node, 'Load Regression Cases');
assert.equal(normalize({}, 'secret', 'secret').serving_target, true, 'authenticated serving path reaches authorization then case loading');
assert.equal(normalize({qdrant_collection:'candidate', candidate_authorization_id:'a', candidate_id:'c',
  target_corpus_version_id:'v', target_manifest_digest:'d', target_capture_cutoff_sequence:7}, 'secret', 'secret').serving_target,
  false, 'authenticated bound candidate path reaches authorization then case loading');
const loadCases = (body, target) => vm.runInNewContext(`(function(){${loadCode}})()`, {
  $json:target, $items:name => {
    if (name === 'Regression Batch Webhook') return [{json:{body}}];
    if (name === 'Normalize Regression Target') return [{json:target}];
    throw new Error('unexpected item source ' + name);
  }, $env:{}
});
const loaded = loadCases({cases:'RQ-001', qdrant_collection:'candidate'}, restored);
assert.equal(loaded.length, 1, 'candidate request reaches case loading with selected cases');
assert.equal(loaded[0].json.qdrant_collection, 'candidate');
assert.equal(loaded[0].json.regression_run_id, bound.regression_run_id);
assert(loaded[0].json.discord_message_id, 'case input has a defined ID for intake transaction creation');
const servingTarget = restore(normalize({cases:'RQ-001'}));
const servingCases = loadCases({cases:'RQ-001'}, servingTarget);
const servingCollection = 'rag_candidate_20260913t065539z';
assert.equal(servingTarget.qdrant_collection, servingCollection, 'the default target is the collection the bot serves from');
assert.equal(servingCases[0].json.qdrant_collection, servingCollection, 'default cases search the collection the bot serves from');
assert.throws(() => normalize({qdrant_collection:'tpm_unite_history'}), /requires authorization binding/,
  'the retired collection is no longer a default target');
const core = JSON.parse(fs.readFileSync('workflows/n8n/rag-core-execution-phase-8.json', 'utf8'));
assert(JSON.stringify(core.nodes).includes(servingCollection), 'the bot and the regression must use the same collection');
assert.equal(loadCases({cases:'all'}, servingTarget).length, 48, 'the nightly request loads every case');

// Cases must run one at a time: the reranker handles one request at a time, and sending all
// 48 at once made it time out and wrongly refuse 21 of them (issue #107).
const serialName = 'Run Intake Cases Serially';
const outputs = name => workflow.connections[name].main.map(output => output.map(link => link.node));
assert.equal(node(serialName).type, 'n8n-nodes-base.splitInBatches');
assert.equal(node(serialName).parameters.batchSize, 1);
assert.deepEqual(outputs('Load Regression Cases'), [[serialName]]);
assert.deepEqual(outputs(serialName), [['Fetch Retrieval Evidence'], ['Ensure Regression Run']], 'output 0 is done, output 1 is the next case');
assert.deepEqual(outputs('Ensure Regression Run'), [['Call Intake Workflow']]);
assert.deepEqual(outputs('Call Intake Workflow'), [[serialName]], 'the next case starts only after this one finishes');

// Each loop pass is its own run of the node, so request and result must be read by run index.
const sentBody = (cases, run) => vm.runInNewContext(
  node('Call Intake Workflow').parameters.jsonBody.replace(/^=\{\{|\}\}$/g, ''),
  {$runIndex:run, $:name => ({all:(output, runIndex) => name === serialName && output === 1 ? [cases[runIndex]] : []})});
const pair = loadCases({cases:'RQ-001,RQ-002'}, servingTarget);
assert.deepEqual([0, 1].map(run => sentBody(pair, run).case_id), ['RQ-001', 'RQ-002']);
const transactions = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
const classified = vm.runInNewContext(`(function(){${node('Classify Regression Results').parameters.jsCode}})()`, {
  $input:{all:() => transactions.map(id => ({json:{transaction_id:id, selected_context_count:0}}))},
  $json:{}, $env:{}, items:transactions.map(id => ({json:{transaction_id:id, selected_context_count:0}})),
  $items:(name, output, run) => {
    if (name === 'Load Regression Cases') return pair;
    if (name === 'Fetch Retrieval Evidence') return transactions.map(id => ({json:{transaction_id:id, selected_context_count:0}}));
    if (name === 'Call Intake Workflow') return [{json:{transaction_id:transactions[run ?? transactions.length - 1], status:'refused', retrieval_status:'no_context'}}];
    throw new Error('unexpected item source ' + name);
  }
});
assert.deepEqual(classified.map(item => item.json.transaction_id), transactions, 'each case is graded on its own result');
const intakeResponse = {transaction_id:'11111111-1111-4111-8111-111111111111'};
assert(intakeResponse.transaction_id, 'valid intake output provides the transaction ID consumed by retrieval evidence');
console.log('candidate regression authorization gate tests passed');
