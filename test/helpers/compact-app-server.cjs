'use strict';

// A stdio-only Codex fixture. Replies intentionally omit the JSON-RPC version.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
assert.deepEqual(process.argv.slice(2), ['app-server', '--listen', 'stdio://']);
const options = fs.existsSync('mock-app-server.json') ? JSON.parse(fs.readFileSync('mock-app-server.json')) : {};
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
const methods = ['initialize', 'initialized', 'thread/resume', 'thread/compact/start'];
let step = 0;
let threadId;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { jsonrpc, id, method, params } = JSON.parse(line);
  assert.equal(jsonrpc, '2.0');
  if (method === 'account/rateLimits/read') {
    assert.ok(step >= 2);
    assert.deepEqual(params, { excludeResetCreditDetails: true });
    return send({ id, result: { rateLimits: options.rateLimits } });
  }
  assert.equal(method, methods[step++]);
  if (options.failId && options.failId === id) {
    send({ id, error: { code: -32000, message: 'Rejected ' + method } });
    return;
  }
  switch (method) {
    case 'initialize':
      assert.equal(id, 1);
      assert.deepEqual(params, { clientInfo: { name: 'codex-bridge', version: '2.1.0' } });
      send({ id, result: {} });
      break;
    case 'initialized':
      assert.equal(id, undefined);
      assert.deepEqual(params, {});
      if (options.rateLimits) send({ method: 'account/rateLimits/updated', params: { rateLimits: options.rateLimits } });
      break;
    case 'thread/resume':
      assert.equal(id, 2);
      assert.equal(params.excludeTurns, true);
      assert.equal(params.cwd, process.cwd());
      if (options.model) assert.equal(params.model, options.model);
      if (options.serviceTier) assert.equal(params.serviceTier, options.serviceTier);
      threadId = params.threadId;
      send({ id, result: { thread: { id: threadId } } });
      break;
    case 'thread/compact/start': {
      assert.equal(id, 3);
      assert.deepEqual(params, { threadId });
      send({ id, result: {} });
      const notify = (method, data) => send({ method, params: { threadId, ...data } });
      const item = { type: 'contextCompaction', id: 'compact-item' };
      notify('item/started', { item });
      if (options.hang) break;
      if (options.notifyError) {
        notify('error', { willRetry: false, error: { message: 'Native compaction error' } });
        break;
      }
      notify('error', { willRetry: true, error: { message: 'Retry in progress' } });
      if (!options.noUsage) {
        notify('thread/tokenUsage/updated', { tokenUsage: { last: options.last || { inputTokens: 36000, outputTokens: 700 },
          modelContextWindow: 258400 } });
      }
      if (options.rollout) {
        const file = path.join(process.env.CODEX_HOME, options.rollout);
        const timestamp = new Date().toISOString();
        fs.appendFileSync(file, JSON.stringify({ type: 'compacted', timestamp, payload: {} }) + '\n' +
          JSON.stringify({ type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
            last_token_usage: { total_tokens: 35000 }, model_context_window: 258400 } } }) + '\n');
      }
      notify('item/completed', { item });
      notify('thread/compacted', {});
      notify('turn/completed', { turn: { status: options.status || 'completed', error: { message: 'Turn ended' } } });
      break;
    }
  }
});
