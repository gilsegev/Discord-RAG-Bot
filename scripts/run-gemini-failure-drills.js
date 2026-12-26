#!/usr/bin/env node
// Live failure drills. D1-D5 fail Gemini (docs/Gemini failure handling design.md, section 8).
// S1-S3 fail the embedder, Qdrant and the reranker (docs/Phase 9C.5 operator runbook.md).
// Sends REAL requests to the production intake webhook: every drill except D5 posts in the
// given Discord channel, and every drill queues a real #bot-ops alert.
//
// Run it through Railway so the secrets come from the n8n service:
//   railway run --service n8n node scripts/run-gemini-failure-drills.js \
//     --drill D1 --channel-id <test channel id> --confirm-production
//
// Exit codes: 0 all passed, 1 a drill failed or was inconclusive, 2 refused to run.

const DEFAULT_BASE_URL = 'https://n8n-production-951e.up.railway.app';
const WEBHOOK_PATH = '/webhook/rag-intake-phase-9';
const QUESTION = 'How does the partnership interview at Meta work, and do I need technical examples for it?';
const FIRST_SENTENCE = 'I could not generate an answer because of a technical problem.';
const FULL_TEXT = `${FIRST_SENTENCE} The admins have been notified.`;
const WEBHOOK_TIMEOUT_MS = 240000;
const DISCORD_TIMEOUT_MS = 20000;
const DISCORD_EPOCH_MS = 1420070400000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// reason -> HTTP statuses that may produce it.
const DRILLS = {
  D1: { title: 'wrong model', expect: { gemini_model_not_found: [404] } },
  D2: { title: 'bad API key', expect: { gemini_auth_failed: [401, 403], gemini_generation_failed: [400] } },
  D3: { title: 'mangled request', expect: { gemini_generation_failed: [400] } },
  D4: { title: 'unreachable', expect: { gemini_unavailable: [0] }, noResponse: true },
  D5: { title: 'passive failure', expect: { gemini_model_not_found: [404] }, passive: true },
  // The services themselves keep running: only this one request is sent to a dead address.
  S1: { title: 'embedder unreachable', service: 'embedder', expect: { query_embedding_failed: [0] } },
  S2: { title: 'Qdrant unreachable', service: 'qdrant', expect: { qdrant_query_failed: [0] } },
  S3: { title: 'reranker unreachable', service: 'reranker', expect: { reranker_failed: [0] } },
};
const DRILL_GROUPS = {
  all: Object.keys(DRILLS).filter((name) => !DRILLS[name].service),
  services: Object.keys(DRILLS).filter((name) => DRILLS[name].service),
};

// These mean Gemini was called and replied normally, so the fault was not applied.
const GEMINI_REPLIED_REASONS = ['gemini_context_insufficient', 'gemini_uncited_answer', 'gemini_post_decision_rejected'];

const USAGE = `Usage:
  railway run --service n8n node scripts/run-gemini-failure-drills.js \\
    --drill <D1|D2|D3|D4|D5|all|S1|S2|S3|services> --channel-id <test channel id> [--channel-name <name>] --confirm-production

Environment (never arguments):
  N8N_WEBHOOK_SHARED_SECRET   required
  N8N_WEBHOOK_BASE_URL        optional, default ${DEFAULT_BASE_URL}
  DISCORD_BOT_TOKEN           optional, reads the posted message back from Discord`;

function refuse(message) {
  console.error(`REFUSED: ${message}\n\n${USAGE}\n\nNothing was sent.`);
  process.exit(2);
}

function parseArgs(argv) {
  const args = {};
  const valued = { '--drill': 'drill', '--channel-id': 'channelId', '--channel-name': 'channelName' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--help' || argv[i] === '-h') {
      console.log(USAGE);
      process.exit(0);
    }
    if (argv[i] === '--confirm-production') {
      args.confirmed = true;
      continue;
    }
    const key = valued[argv[i]];
    // The argument is not echoed: it could be a secret typed by mistake.
    if (!key) refuse(`argument ${i + 1} is not recognised. Secrets are read from the environment only.`);
    const value = argv[++i];
    if (!value || value.startsWith('--')) refuse(`${argv[i - 1]} needs a value.`);
    args[key] = value;
  }
  return args;
}

function readConfig() {
  const args = parseArgs(process.argv.slice(2));
  const drill = String(args.drill || '');
  if (!drill) refuse('--drill is required.');
  if (!Object.hasOwn(DRILL_GROUPS, drill) && !Object.hasOwn(DRILLS, drill)) refuse('--drill must be D1 to D5, all (D1-D5), S1 to S3, or services (S1-S3).');
  if (!/^\d{17,20}$/.test(args.channelId || '')) refuse('--channel-id must be a Discord channel id (17-20 digits).');
  if (!args.confirmed) refuse('--confirm-production is required: this calls production and posts in Discord.');

  const secret = process.env.N8N_WEBHOOK_SHARED_SECRET || '';
  if (!secret) refuse('N8N_WEBHOOK_SHARED_SECRET is not set. Run this through `railway run --service n8n`.');

  let base;
  try {
    base = new URL(process.env.N8N_WEBHOOK_BASE_URL || DEFAULT_BASE_URL);
  } catch {
    refuse('N8N_WEBHOOK_BASE_URL is not a valid URL.');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if (base.protocol !== 'https:' && !(local && base.protocol === 'http:')) {
    refuse('N8N_WEBHOOK_BASE_URL must use https, because the webhook secret is sent to it.');
  }

  return {
    drills: DRILL_GROUPS[drill] || [drill],
    channelId: args.channelId,
    channelName: args.channelName || 'gemini-drill-test',
    webhookUrl: new URL(WEBHOOK_PATH, base).toString(),
    host: base.host,
    secret,
    discordToken: process.env.DISCORD_BOT_TOKEN || '',
  };
}

// Everything that came from a response goes through this before it is printed.
function redact(value, config) {
  let text = String(value);
  for (const secret of [config.secret, config.discordToken, process.env.GEMINI_API_KEY]) {
    if (secret) text = text.split(secret).join('[redacted]');
  }
  return text.replace(/AIza[\w-]*/g, '[redacted]').replace(/invalid-drill-key/g, '[redacted]');
}

function newSnowflake() {
  const random = BigInt(Math.floor(Math.random() * (1 << 22)));
  return ((BigInt(Date.now() - DISCORD_EPOCH_MS) << 22n) | random).toString();
}

function buildPayload(drill, messageId, config) {
  return {
    user_query: QUESTION,
    discord_message_id: messageId,
    channel_id: config.channelId,
    channel_name: config.channelName,
    author_id_hash: 'gemini-drill',
    trigger_source: 'evaluator_manual',
    run_mode: 'full_answer',
    response_mode: 'discord_test',
    allow_gemini: true,
    allow_discord_post: true,
    requested_by: 'gemini-drill',
    fault_injection: drill,
    // capture_candidate is left out on purpose: the question must not enter the corpus.
  };
}

async function discordGet(path, config) {
  try {
    const response = await fetch(`https://discord.com/api/v10${path}`, {
      headers: {
        Authorization: `Bot ${config.discordToken}`,
        'User-Agent': 'DiscordBot (https://discord.com, 1.0)',
      },
      signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  } catch (error) {
    return { status: 0, body: null, error: error.name };
  }
}

function lookupSql(where) {
  return `SELECT t.transaction_id, t.created_at, t.route_type, t.status, t.response_status,
       t.failure_reason, t.refusal_reason, t.final_response_text,
       t.generation_metadata->>'fault_injection' AS drill,
       t.generation_metadata->>'gemini_status_code' AS gemini_status,
       t.generation_metadata->>'gemini_error_code' AS gemini_code,
       t.generation_metadata->>'gemini_error_message' AS gemini_message,
       t.generation_metadata->>'service' AS service,
       t.generation_metadata->>'service_error_message' AS service_message,
       t.generation_metadata->>'core_execution_id' AS n8n_core_execution,
       (t.generation_metadata::text || COALESCE(a.alert_payload::text, '')) ~ 'AIza|invalid-drill-key' AS key_leaked,
       a.alert_id, a.severity, a.alert_code, a.delivery_status, a.delivery_attempts,
       a.delivered_at, a.last_error
FROM rag_transactions t
LEFT JOIN rag_incremental_operator_alerts a
  ON a.alert_payload->>'transaction_id' = t.transaction_id::text
 AND a.alert_code <> 'keep_alive_failed'
WHERE ${where}
ORDER BY t.created_at;`;
}

async function runDrill(drill, config, previousMessageId) {
  const spec = DRILLS[drill];
  const messageId = newSnowflake();
  const checks = [];
  const result = { drill, checks, transactionId: '', messageId, postedId: '', verdict: '', reason: '', stop: false };
  const check = (name, ok, detail = '') => checks.push({ name, state: ok ? 'PASS' : 'FAIL', detail });
  const skip = (name, detail) => checks.push({ name, state: 'NOT CHECKED', detail });
  const end = (verdict, reason, stop = false) => Object.assign(result, { verdict, reason, stop });

  console.log(`\n=== ${drill} (${spec.title}) ===`);
  console.log('Request sent, waiting for the workflow to finish (up to 4 minutes)...');

  let status;
  let raw;
  try {
    const response = await fetch(config.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RAG-Webhook-Secret': config.secret },
      body: JSON.stringify(buildPayload(drill, messageId, config)),
      redirect: 'error',
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    status = response.status;
    raw = await response.text();
  } catch (error) {
    return end('INCONCLUSIVE', `no response from the webhook (${error.name}). The run may still finish; look it up before resending.`, true);
  }

  let row = null;
  try {
    const parsed = JSON.parse(raw);
    row = Array.isArray(parsed) ? parsed[0] : parsed;
  } catch {
    // reported below
  }
  if (status !== 200 || !row || !UUID.test(row.transaction_id || '')) {
    return end('FAIL', `webhook returned HTTP ${status} without a transaction: ${redact(raw, config).slice(0, 300)}`, true);
  }

  result.transactionId = row.transaction_id;
  const metadata = row.generation_metadata || {};
  const reason = String(row.failure_reason || '');
  const refusal = String(row.refusal_reason || '');
  const show = (value) => redact(JSON.stringify(value ?? null), config);

  if (row.status === 'answered' || (!reason && GEMINI_REPLIED_REASONS.includes(refusal))) {
    return end('FAIL', `the fault was not applied: ${spec.service ? 'every service' : 'Gemini'} replied normally (status ${show(row.status)}). Is the new workflow version live?`, true);
  }
  if (spec.service && !reason) {
    return end('INCONCLUSIVE', `the question was refused before the ${spec.service} mattered (refusal ${show(refusal)}), or the new workflow version is not live.`);
  }
  if (!spec.service && (!reason.startsWith('gemini_') || reason === 'gemini_not_executed')) {
    return end('INCONCLUSIVE', `Gemini was never called (status ${show(row.status)}, refusal ${show(refusal)}, failure ${show(reason)}), so this proves nothing.`);
  }

  check('status is failed', row.status === 'failed', show(row.status));
  check('failure_reason is expected', Object.hasOwn(spec.expect, reason), show(reason));
  check('refusal_reason matches failure_reason', refusal === reason, show(refusal));
  check('metadata names this drill', metadata.fault_injection === drill, show(metadata.fault_injection));
  if (spec.service) {
    check('metadata names the service', metadata.service === spec.service, show(metadata.service));
    check('service status code fits the reason', (spec.expect[reason] || []).includes(metadata.service_status_code), show(metadata.service_status_code));
    check('metadata has the error message', Boolean(metadata.service_error_message), show(metadata.service_error_message));
  } else {
    check('Gemini status code fits the reason', (spec.expect[reason] || []).includes(metadata.gemini_status_code), show(metadata.gemini_status_code));
    check('metadata has the error message', Boolean(metadata.gemini_error_message), show(metadata.gemini_error_message));
    if (spec.noResponse) {
      const ms = Number(metadata.latency_ms || 0);
      skip('failure was a timeout', `Gemini step took ${ms} ms. About 5000 means the timeout fired; much less means the network refused the connection.`);
    } else {
      check('metadata has the error code', Boolean(metadata.gemini_error_code), show(metadata.gemini_error_code));
      check('metadata has the raw response', Boolean(metadata.gemini_raw_response));
    }
    check('metadata severity is critical', metadata.gemini_failure_severity === 'critical', show(metadata.gemini_failure_severity));
  }
  check('metadata refusal_class is generation_failure', metadata.refusal_class === 'generation_failure', show(metadata.refusal_class));
  check('metadata has the n8n execution id', Boolean(metadata.core_execution_id), show(metadata.core_execution_id));
  check('no API key or drill key in the response', !/AIza|invalid-drill-key/.test(raw));

  const text = String(row.final_response_text || '');
  result.postedId = /^\d{17,20}$/.test(row.discord_response_message_id || '') ? row.discord_response_message_id : '';

  if (spec.passive) {
    check('took the passive route', row.route_type === 'passive_candidate', show(row.route_type));
    check('response_status is not_posted', row.response_status === 'not_posted', show(row.response_status));
    check('no Discord message id', !row.discord_response_message_id, show(row.discord_response_message_id));
    check('no user text recorded', text === '', show(text));
    if (!config.discordToken) {
      skip('channel stayed silent in Discord', 'DISCORD_BOT_TOKEN is not set');
    } else {
      const after = previousMessageId && BigInt(previousMessageId) > BigInt(messageId) ? previousMessageId : messageId;
      const me = await discordGet('/users/@me', config);
      const recent = await discordGet(`/channels/${config.channelId}/messages?after=${after}&limit=100`, config);
      if (me.status !== 200 || recent.status !== 200 || !Array.isArray(recent.body)) {
        skip('channel stayed silent in Discord', `Discord returned HTTP ${me.status} / ${recent.status}`);
      } else {
        const posts = recent.body.filter((message) => message.author && message.author.id === me.body.id);
        check('channel stayed silent in Discord', posts.length === 0, `${posts.length} bot message(s) since the drill started`);
      }
    }
  } else {
    check('response_status is posted', row.response_status === 'posted', show(row.response_status));
    check('user text is exact', text === FULL_TEXT,
      text === FIRST_SENTENCE ? 'only the first sentence was sent, so the alert was NOT queued' : show(text));
    check('Discord message id returned', Boolean(result.postedId));
    if (!config.discordToken) {
      skip('posted message text in Discord', 'DISCORD_BOT_TOKEN is not set');
    } else if (result.postedId) {
      const message = await discordGet(`/channels/${config.channelId}/messages/${result.postedId}`, config);
      if (message.status === 200 && message.body) {
        check('posted message text in Discord', message.body.content === FULL_TEXT, show(message.body.content));
      } else if (message.status === 404) {
        check('posted message text in Discord', false, 'Discord says the message does not exist');
      } else {
        skip('posted message text in Discord', `Discord returned HTTP ${message.status}`);
      }
    }
  }

  const failed = checks.filter((item) => item.state === 'FAIL').length;
  return end(failed ? 'FAIL' : 'PASS', failed ? `${failed} check(s) failed` : '');
}

function printResult(result) {
  for (const item of result.checks) {
    console.log(`  [${item.state}] ${item.name}${item.detail ? `: ${item.detail}` : ''}`);
  }
  console.log(`  Transaction: ${result.transactionId || `not returned (discord_message_id ${result.messageId})`}`);
  console.log(`  ${result.drill}: ${result.verdict}${result.reason ? ` - ${result.reason}` : ''}`);
}

async function main() {
  const config = readConfig();
  console.log(`Target: ${config.host} (production intake), channel ${config.channelId}, drills ${config.drills.join(', ')}`);

  const results = [];
  let lastPostedId = '';
  for (const drill of config.drills) {
    const result = await runDrill(drill, config, lastPostedId);
    printResult(result);
    results.push(result);
    if (result.postedId) lastPostedId = result.postedId;
    if (result.stop) break;
  }

  const notRun = config.drills.slice(results.length);
  console.log('\n=== Summary ===');
  for (const result of results) console.log(`  ${result.drill}: ${result.verdict}  ${result.transactionId}`);
  for (const drill of notRun) console.log(`  ${drill}: NOT RUN (stopped after the problem above)`);

  const ids = results.map((result) => `'${result.messageId}'`).join(', ');
  console.log('\nConfirm the record and the alert delivery (read-only). The alert workflow runs every 5 minutes,');
  console.log("so wait for it, then expect one alert per drill with delivery_status 'sent' and key_leaked false:\n");
  console.log(lookupSql(`t.discord_message_id IN (${ids})`));

  console.log('\nThis script does NOT verify:');
  console.log('  - the alert row or its delivery (use the SQL above)');
  console.log('  - the #bot-ops message itself: check that it arrived, starts with the drill name, and its ids open the right records');
  console.log('  - the Phoenix Gemini span (D1-D5): check that it carries the reason and code');
  console.log('  - 402, 429 and 5xx responses, which no drill produces');
  console.log('\nThe last check (D6, recovery) is done by a person: mention the bot in the Discord test channel with a normal question,');
  console.log(`for example "${QUESTION}"`);
  console.log('Expect a normal answer with citations. This also covers the real Discord listener path.');

  // Not process.exit(): it can cut off piped output on Windows.
  process.exitCode = notRun.length === 0 && results.every((result) => result.verdict === 'PASS') ? 0 : 1;
}

main().catch((error) => {
  console.error(`Drill runner error: ${error.name}`);
  process.exitCode = 1;
});
