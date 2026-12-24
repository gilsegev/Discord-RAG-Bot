// The bot's own @mention tag must not reach the search query, the reranker or Gemini.
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const core = JSON.parse(fs.readFileSync('workflows/n8n/rag-core-execution-phase-8.json', 'utf8'));
const code = name => core.nodes.find(node => node.name === name).parameters.jsCode;

const USER_TAG = '<@1528849980465479861>';
const ROLE_TAG = '<@&1528895238100484251>';
const QUESTION = 'can you share any recent interview loops information about Amazon?';

function prepare(text, trigger_source = 'discord_active') {
  const state = { trigger_source, transaction_id: 't1', query_hash: 'h1', user_query: text, normalized_query: `search_query: ${text}` };
  return vm.runInNewContext(`(function(){${code('Prepare Embedding Request')}})()`, {
    $json: {},
    $items: name => {
      assert.strictEqual(name, 'Initialize Runtime State');
      return [{ json: state }];
    },
  })[0].json;
}
function check(text, expected, trigger) {
  const out = prepare(text, trigger);
  assert.strictEqual(out.user_query, expected);
  assert.strictEqual(out.normalized_query, `search_query: ${expected}`);
  assert.strictEqual(out.query_hash, 'h1');
  assert.strictEqual(out.transaction_id, 't1');
}

// Both tags, with and without punctuation, give exactly the untagged question.
for (const tag of [USER_TAG, ROLE_TAG, '<@!1528849980465479861>']) {
  for (const text of [`${tag} ${QUESTION}`, `${tag} : ${QUESTION}`, `${tag}: ${QUESTION}`, `${tag}, ${QUESTION}`, `${QUESTION} ${tag}`]) check(text, QUESTION);
}
check(`Hey ${USER_TAG}, how do L6 loops work?`, 'Hey, how do L6 loops work?');
check(`${USER_TAG} ${ROLE_TAG} ${QUESTION}`, QUESTION);

// Untagged questions are untouched, including regression runs.
check(QUESTION, QUESTION);
check(': odd start ?', ': odd start ?', 'regression');

// Other members' and roles' tags stay.
check(`${USER_TAG} what did <@123456789012345678> say about Meta?`, 'what did <@123456789012345678> say about Meta?');
check('<@&999999999999999999> any tips?', '<@&999999999999999999> any tips?');

// Only a tag, and passive messages: unchanged.
check(USER_TAG, USER_TAG);
check(`${ROLE_TAG} ?`, `${ROLE_TAG} ?`);
check(`${USER_TAG} hello`, `${USER_TAG} hello`, 'discord_passive');

// The gate runs first and handles the bot's tag itself (scripts/test-safety-gate-general-questions.js).
assert.ok(!/BOT_TAGS/.test(code('Initialize Runtime State')));

// Everything after the search reads the cleaned text through this node.
assert.match(code('Build Embedding Result'), /\$items\('Prepare Embedding Request'\)/);

console.log('bot tag stripping ok');
