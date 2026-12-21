const assert = require('assert');
const fs = require('fs');

const controller = JSON.parse(fs.readFileSync('workflows/n8n/rag-incremental-scheduled-controller-phase-9c5.json'));
const runner = JSON.parse(fs.readFileSync('workflows/n8n/rag-incremental-scheduled-run-phase-9c5.json'));
const alerts = JSON.parse(fs.readFileSync('workflows/n8n/rag-incremental-operator-alerts-phase-9c5.json'));
const node = (workflow, name) => {
  const found = workflow.nodes.find(candidate => candidate.name === name);
  assert(found, `missing node ${name}`);
  return found;
};
const destinations = (workflow, name, branch = 0) => (workflow.connections[name]?.main?.[branch] || []).map(value => value.node);

assert.strictEqual(controller.active, false);
assert.strictEqual(controller.settings.timezone, 'UTC');
assert.strictEqual(runner.active, false);
assert(node(controller, 'Low Traffic Schedule'));
assert.match(node(controller, 'Low Traffic Schedule').parameters.rule.interval[0].expression, /PHASE9C5_CRON/);
assert.match(node(controller, 'Prepare Scheduled Attempt').parameters.query, /rag_prepare_incremental_schedule_attempt/);
assert.match(node(controller, 'Build Shadow Validated Plan').parameters.url, /INCREMENTAL_WORKER_URL/);
assert.deepStrictEqual(destinations(controller, 'Build Shadow Validated Plan'), ['Plan Has Ready Work?']);
assert.deepStrictEqual(destinations(controller, 'Plan Has Ready Work?', 0), ['Attach Plan Safety Gates']);
assert.deepStrictEqual(destinations(controller, 'Plan Has Ready Work?', 1), ['Plan Is Deferred Only?']);
assert.deepStrictEqual(destinations(controller, 'Plan Is Deferred Only?', 0), ['Finish Deferred Plan Attempt']);
assert.deepStrictEqual(destinations(controller, 'Finish Deferred Plan Attempt'), ['Queue Skipped Alert']);
assert.match(node(controller, 'Finish Deferred Plan Attempt').parameters.query, /'no_work'/);
assert.match(node(controller, 'Attach Plan Safety Gates').parameters.query, /rag_attach_incremental_schedule_plan/);
assert.deepStrictEqual(destinations(controller, 'Should Build Plan?', 1), ['Finish Skipped Attempt']);
assert.deepStrictEqual(destinations(controller, 'Plan Is Safe?', 0), ['Execution Requested?']);
assert.deepStrictEqual(destinations(controller, 'Plan Is Safe?', 1), ['Finish Unsafe Plan Attempt']);
assert.deepStrictEqual(destinations(controller, 'Execution Requested?', 0), ['Mark Attempt Dispatched']);
assert.deepStrictEqual(destinations(controller, 'Execution Requested?', 1), ['Finish Dry Plan Attempt']);
assert.match(node(runner, 'Verify Ready Attempt').parameters.query, /manual_execute/);
assert(node(runner, 'Scheduled Run Webhook'));
assert.match(node(controller, 'Call Proven Scheduled Runner').parameters.url, /scheduled-run-phase-9c5/);
// The controller waits for the whole scheduled run (6-7 min in Dec 2026). Without an explicit
// timeout n8n aborts at 300000 ms, which left every attempt from Dec 15 stuck in 'dispatched'
// with no outcome alert. A timeout must instead reach Finish Scheduled Attempt as a failure.
const runnerCall = node(controller, 'Call Proven Scheduled Runner');
assert(runnerCall.parameters.options.timeout >= 30 * 60 * 1000, 'runner call needs a timeout well above a 6-7 min run');
assert.strictEqual(runnerCall.onError, 'continueRegularOutput');
assert.deepStrictEqual(destinations(controller, 'Call Proven Scheduled Runner'), ['Finish Scheduled Attempt']);
const finishQuery = node(controller, 'Finish Scheduled Attempt').parameters.query;
assert.doesNotMatch(finishQuery, /\$json\.body\.\w/, 'Finish must not read $json.body fields directly: there is no body after a timeout');
assert.match(finishQuery, /controller_error/);
assert.match(finishQuery, /ELSE 'failed' END/);
assert.match(node(controller, 'Queue Attempt Outcome Alert').parameters.query, /incremental_run_/);
assert.deepStrictEqual(destinations(controller, 'Finish Unsafe Plan Attempt'), ['Queue Unsafe Plan Alert']);
assert(!JSON.stringify(controller).includes('collections/tpm_unite_history/points'));

assert.match(node(runner, 'Create Incremental Run').parameters.url, /rag-incremental-phase-9c4/);
assert.match(node(runner, 'Run Baseline Regression').parameters.url, /rag-regression-batch/);
assert.match(node(runner, 'Run Replacement Preflight').parameters.url, /rag-incremental-phase-9c4/);
assert.match(node(runner, 'Apply Replacement').parameters.jsonBody, /PHASE9C4_APPLY/);
assert.match(node(runner, 'Run Post Regression').parameters.jsonBody, /maintenance_validation_run_id/);
assert.deepStrictEqual(destinations(runner, 'Drain Timed Out?', 0), ['Cancel Timed Out Drain']);
assert.deepStrictEqual(destinations(runner, 'Drain Timed Out?', 1), ['Wait For Active Retrievals']);
assert.deepStrictEqual(destinations(runner, 'Apply Verified?', 1), ['Rollback Failed Validation']);
assert.deepStrictEqual(destinations(runner, 'Post Regression Matches?', 1), ['Rollback Failed Validation']);
assert(!JSON.stringify(runner).includes('qdrant.railway.internal'));

// Baseline hardening (Dec 5 2026 freeze: RQ-001 reranker_failed -> 42/2/4 -> run left `created`).
// 1. The reranker is woken before the run is created, and the warm-up can never block the run.
assert.deepStrictEqual(destinations(runner, 'Verify Ready Attempt'), ['Warm Up Reranker']);
assert.deepStrictEqual(destinations(runner, 'Warm Up Reranker'), ['Create Incremental Run']);
const warmUp = node(runner, 'Warm Up Reranker');
assert.match(warmUp.parameters.url, /RERANKER_URL/);
assert.match(warmUp.parameters.url, /\/health/);
assert.strictEqual(warmUp.onError, 'continueRegularOutput');
assert.strictEqual(warmUp.retryOnFail, true);
// A 503 while the reranker wakes must count as a failure so retryOnFail retries it (Gil, #84 review).
assert.strictEqual(warmUp.parameters.options.response.response.neverError, false);
assert(warmUp.maxTries >= 3);
// 2. A baseline mismatch marks the run failed instead of throwing and leaving it `created`.
assert.deepStrictEqual(destinations(runner, 'Require Accepted Baseline'), ['Baseline Accepted?']);
assert.deepStrictEqual(destinations(runner, 'Baseline Accepted?', 0), ['Record Baseline Regression']);
assert.deepStrictEqual(destinations(runner, 'Baseline Accepted?', 1), ['Fail Run After Baseline']);
assert.deepStrictEqual(destinations(runner, 'Fail Run After Baseline'), ['Return Baseline Failure']);
assert.match(node(runner, 'Fail Run After Baseline').parameters.query, /rag_fail_incremental_run\(/);
assert.match(node(runner, 'Fail Run After Baseline').parameters.query, /Normalize Run Request/);
assert.deepStrictEqual(node(runner, 'Fail Run After Baseline').credentials, node(runner, 'Verify Ready Attempt').credentials);
assert(!node(runner, 'Require Accepted Baseline').parameters.jsCode.includes('throw'), 'baseline gate must not throw');

const vm = require('vm');
const runCode = (name, json, items = {}) => vm.runInNewContext(
  `(function () { ${node(runner, name).parameters.jsCode}\n})()`,
  { $json: json, $items: itemName => { assert(itemName in items, `unexpected $items(${itemName})`); return [{ json: items[itemName] }]; } }
)[0].json;
const accepted = runCode('Require Accepted Baseline', { statusCode: 200, body: { run_id: 'r1', case_count: 48, pass_count: 43, fail_count: 1, review_count: 4 } });
assert.strictEqual(accepted.baseline_accepted, true);
assert.strictEqual(accepted.run_id, 'r1', 'Record Baseline Regression reads $json.run_id');
const dec5 = runCode('Require Accepted Baseline', { statusCode: 200, body: { run_id: 'r2', case_count: 48, pass_count: 42, fail_count: 2, review_count: 4 } });
assert.strictEqual(dec5.baseline_accepted, false);
assert.strictEqual(dec5.baseline_counts.pass_count, 42);
const regressionDown = runCode('Require Accepted Baseline', { statusCode: 500, body: { error: 'boom' } });
assert.strictEqual(regressionDown.baseline_accepted, false);
assert.strictEqual(regressionDown.baseline_http_status, 500);
const failure = runCode('Return Baseline Failure', { incremental_run_id: 'scheduled-x', run_state: 'failed', runtime_state: 'serving' }, {
  'Require Accepted Baseline': dec5,
  'Normalize Run Request': { incremental_run_id: 'scheduled-x' },
});
assert.strictEqual(failure.status, 'failed', 'controller records the attempt as failed');
assert.strictEqual(failure.incremental_run_id, 'scheduled-x', 'controller alert carries the run id');
assert.strictEqual(failure.qdrant_mutations, false);
assert.strictEqual(failure.run_state, 'failed');
assert.strictEqual(failure.failure_reason, 'baseline_regression_mismatch');
assert.strictEqual(alerts.active, false);
assert.match(node(alerts, 'Load Queued Incremental Alerts').parameters.query, /delivery_status='queued'/);
assert.match(node(alerts, 'Prepare Alert Delivery').parameters.jsCode, /INCREMENTAL_ALERT_WEBHOOK_URL/);
assert.deepStrictEqual(destinations(alerts, 'Alert Destination Configured?', 0), ['Send Operator Alert']);
// A missing destination fails the execution visibly instead of holding alerts silently (Gil, #84 review).
assert.deepStrictEqual(destinations(alerts, 'Alert Destination Configured?', 1), ['Flag Missing Alert Destination']);
assert.deepStrictEqual(destinations(alerts, 'Flag Missing Alert Destination'), ['Fail Missing Alert Destination']);
assert.match(node(alerts, 'Flag Missing Alert Destination').parameters.query, /last_error='destination_not_configured'/);
assert.match(node(alerts, 'Flag Missing Alert Destination').parameters.query, /delivery_status='queued'/);
assert.doesNotMatch(node(alerts, 'Flag Missing Alert Destination').parameters.query, /delivery_status\s*=\s*'(sent|failed|suppressed)'/, 'alerts must stay queued so they deliver once configured');
assert.throws(() => vm.runInNewContext(`(function () { ${node(alerts, 'Fail Missing Alert Destination').parameters.jsCode}\n})()`, { $input: { all: () => [{}, {}] } }), /INCREMENTAL_ALERT_WEBHOOK_URL is not set: 2/);
assert(!alerts.nodes.some(candidate => candidate.name === 'Keep Alert Queued'));

// Abandoned-run sweep (Gil, #84 review): an unfinished run can no longer freeze every later night.
const sweep = fs.readFileSync('deploy/phase0/sql/19-incremental-abandoned-run-sweep-migration.sql', 'utf8');
const sweepFn = sweep.slice(sweep.indexOf('CREATE OR REPLACE FUNCTION rag_prepare_incremental_schedule_attempt('));
assert(sweepFn.length > 100, 'migration redefines rag_prepare_incremental_schedule_attempt');
const at = text => { const i = sweepFn.indexOf(text); assert(i >= 0, `missing: ${text}`); return i; };
assert(at("interval '2 hours'") < at('SELECT count(*) INTO v_unfinished_count'), 'sweep runs before overlapping runs are counted');
assert(at("v_stale.run_state='created'") < at('PERFORM rag_fail_incremental_run('), 'only created runs are auto-failed');
at("v_runtime.runtime_state='serving'");
at('v_runtime.active_incremental_run_id IS NULL');
assert.strictEqual((sweepFn.match(/PERFORM rag_fail_incremental_run\(/g) || []).length, 1);
assert(at('INSERT INTO rag_incremental_schedule_attempts(') < at('PERFORM rag_queue_incremental_alert('), 'alerts are queued after the attempt row exists (FK)');
at("'incremental_run_abandoned'"); at("'incremental_run_stuck'"); at("'stuck:'||v_stale.incremental_run_id");
// Everything outside the sweep is the original 12-phase9c5 function, unchanged.
const original = fs.readFileSync('deploy/phase0/sql/12-phase9c5-scheduled-readiness-migration.sql', 'utf8');
const fnText = text => { const i = text.indexOf('CREATE OR REPLACE FUNCTION rag_prepare_incremental_schedule_attempt('); return text.slice(i, text.indexOf('$$;', i) + 3); };
const normalize = text => fnText(text)
  .replace(/    v_stale RECORD;[\s\S]*?    v_alert JSONB;\n/, '')
  .replace(/    -- Abandoned-run sweep[\s\S]*?    END LOOP;\n\n/, '')
  .replace(/\n    FOR v_alert IN[\s\S]*?    END LOOP;\n/, '')
  .replace(",'abandoned_runs_failed',v_abandoned", '');
assert.strictEqual(normalize(sweep), fnText(original), 'sweep migration changes nothing else in the function');
console.log('phase9c5 workflow checks passed');
