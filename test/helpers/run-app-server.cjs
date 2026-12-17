'use strict';

// Single-turn stdio peer. Like Codex, omit jsonrpc on responses and notifications.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');

assert.deepEqual(process.argv.slice(2), ['app-server', '--listen', 'stdio://']);
fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
const options = fs.existsSync('mock-app-server.json') ? JSON.parse(fs.readFileSync('mock-app-server.json')) : {};
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
const turnId = randomUUID();
let threadId, timer, prompt;
const notify = (method, params) => send({ method, params: { threadId, turnId, ...params } });
const item = (phase, type, id, props) => notify('item/' + phase, {
  [phase === 'started' ? 'startedAtMs' : 'completedAtMs']: Date.now(), item: { type, id, ...props },
});
const complete = (status = 'completed') => {
  clearTimeout(timer);
  item('completed', 'commandExecution', 'cmd', { command: 'node -v', exitCode: 0, durationMs: 123 });
  item('completed', 'reasoning', 'thought', { summary: ['Checked', 'versions'] });
  item('completed', 'agentMessage', 'reply', { phase: 'final_answer', text: 'Completed: ' + prompt });
  notify('turn/completed', { turn: { id: turnId, status, error: status === 'failed' ? { message: 'mock failure' } : null } });
};

createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, error } = JSON.parse(line);
  fs.appendFileSync(path.join(process.env.CODEX_HOME, 'requests.jsonl'), line + '\n');
  if (options.failId && id === options.failId) {
    send({ id, error: { code: -32000, message: 'Rejected ' + method } });
    return;
  }
  switch (method) {
    case 'initialize':
      assert.equal(id, 1);
      assert.deepEqual(params, { clientInfo: { name: 'codex-bridge', version: '2.2.0' } });
      send({ id, result: {} });
      break;
    case 'initialized':
      assert.equal(id, undefined);
      assert.deepEqual(params, {});
      if (options.rateLimits) send({ method: 'account/rateLimits/updated', params: { rateLimits: options.rateLimits } });
      break;
    case 'account/rateLimits/read':
      assert.deepEqual(params, { excludeResetCreditDetails: true });
      if (!options.ignoreQuota) send({ id, result: { rateLimits: {
        planType: 'pro', primary: { usedPercent: 16, windowDurationMins: 300 },
      } } });
      break;
    case 'thread/resume':
    case 'thread/start':
      assert.equal(id, 2);
      assert.equal(params.cwd, process.cwd());
      assert.equal(params.approvalPolicy, 'never');
      if (method === 'thread/resume') assert.equal(params.excludeTurns, true);
      threadId = params.threadId || randomUUID();
      send({ id, result: { thread: { id: threadId } } });
      break;
    case 'turn/start': {
      assert.equal(id, 3);
      assert.equal(params.threadId, threadId);
      assert.equal(params.approvalPolicy, 'never');
      const turn = { id: turnId, status: 'inProgress' };
      if (!options.resultOnly) notify('turn/started', { turn });
      send({ id, result: { turn } });
      prompt = params.input[0].text;
      item('completed', 'userMessage', 'original', { content: params.input });
      send({ id: 'interactive', method: 'item/tool/requestUserInput', params: { threadId, turnId } });
      item('started', 'commandExecution', 'cmd', { command: ['node', '-v'] });
      item('started', 'reasoning', 'thought', { summary: [] });
      item('started', 'agentMessage', 'reply', { phase: 'final_answer', text: '' });
      notify('item/commandExecution/outputDelta', { itemId: 'cmd', delta: options.flood ? 'x'.repeat(90000) : 'v24.22.2' });
      notify('item/reasoning/summaryTextDelta', { itemId: 'thought', delta: 'checking ' });
      notify('item/reasoning/textDelta', { itemId: 'thought', delta: 'versions' });
      for (const delta of ['hello', ' world']) notify('item/agentMessage/delta', { itemId: 'reply', delta });
      item('completed', 'fileChange', 'files', { changes: [{ path: 'a.js', kind: { type: 'add' } }] });
      item('completed', 'fileChange', 'map', { changes: { 'b.js': { type: 'delete' }, 'c.js': { kind: 'update' } } });
      item('completed', 'mcpToolCall', 'tool', { server: 'docs', tool: 'read', arguments: {}, result: { ok: true } });
      item('completed', 'collabAgentToolCall', 'sub', { tool: 'wait', agentsStates: { agent: 'ready' } });
      item('completed', 'subAgentActivity', 'activity', { agentPath: 'agent', model: 'mini' });
      item('completed', 'webSearch', 'search', { query: 'release' });
      notify('thread/tokenUsage/updated', { tokenUsage: {
        total: { inputTokens: 20000, cachedInputTokens: 19200, outputTokens: 1500, reasoningOutputTokens: 300 },
        last: { inputTokens: 3000, outputTokens: 500 }, modelContextWindow: 10000,
      } });
      if (!prompt.startsWith('HOLD')) timer = setTimeout(() => complete(prompt.startsWith('FAIL') ? 'failed' : 'completed'), 200);
      break;
    }
    case 'turn/steer': {
      assert.equal(params.threadId, threadId);
      assert.equal(params.expectedTurnId, turnId);
      assert.match(params.clientUserMessageId, /^[\da-f-]{36}$/);
      const text = params.input[0].text;
      if (text === 'reject') {
        send({ id, error: { code: -32602, message: 'mock steer rejected' } });
        break;
      }
      if (text === 'ignore') break;
      item('completed', 'userMessage', 'echo', { content: params.input, clientId: params.clientUserMessageId });
      send({ id, result: { turnId } });
      if (text === 'finish') timer = setTimeout(complete, 60);
      break;
    }
    case 'turn/interrupt':
      assert.deepEqual(params, { threadId, turnId });
      send({ id, result: {} });
      complete('interrupted');
      break;
    default:
      assert.equal(id, 'interactive');
      assert.equal(error.code, -32601);
  }
});
