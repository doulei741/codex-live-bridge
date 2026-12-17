'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFakeCodexFixture, startMcpClient, measureStream } = require('./helpers/stdio.cjs');
const { dispatch } = require('../src/mcp-server');
const { RunStore } = require('../src/run-store');
const { computeContextTelemetry, formatUsage } = require('../src/usage');

const SERVER_PATH = path.resolve(__dirname, '..', 'src', 'mcp-server.js');
const UI_HTML_PATH = path.resolve(__dirname, '..', 'dist', 'ui.html');

test('MCP server exposes Antigravity MCP App resources, entrypoints, live streaming, wait checkpoints, and kill', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-e2e-'));
  const fakeCodex = createFakeCodexFixture(tmpDir);
  // Reproduce the installed layout without access to this checkout's node_modules.
  const plugin = path.join(tmpDir, 'plugin');
  fs.cpSync(path.dirname(SERVER_PATH), path.join(plugin, 'src'), { recursive: true });
  fs.mkdirSync(path.join(plugin, 'dist'));
  fs.copyFileSync(UI_HTML_PATH, path.join(plugin, 'dist', 'ui.html'));
  const client = startMcpClient(tmpDir, fakeCodex, path.join(plugin, 'src', 'mcp-server.js'));

  try {
    // 1. initialize
    const init = await client.rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: { extensions: { 'com.google.antigravity/ui': { entrypoints: ['aux_pane', 'global'] } } },
    });
    assert.deepEqual(init.result.capabilities, { tools: {}, resources: {} });
    assert.equal(init.result.serverInfo.name, 'codex-bridge');
    assert.equal(init.result.serverInfo.version, '2.0.0');

    // 2. resources/list & resources/read
    const resList = await client.rpc('resources/list');
    assert.equal(resList.result.resources.length, 1);
    assert.equal(resList.result.resources[0].uri, 'ui://codex-bridge/monitor.html');
    assert.equal(resList.result.resources[0].mimeType, 'text/html;profile=mcp-app');

    const resRead = await client.rpc('resources/read', { uri: 'ui://codex-bridge/monitor.html' });
    assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.match(resRead.result.contents[0].text, /<!doctype html>/i);
    assert.ok(Buffer.byteLength(resRead.result.contents[0].text) < 500 * 1024);
    assert.doesNotMatch(resRead.result.contents[0].text, /<script\b[^>]*\bsrc\s*=|<link\b[^>]*rel=["']stylesheet["']|\/\*__INLINE_(?:CSS|JS)__\*\//i);

    // 3. tools/list verifies aux_pane/global entrypoints and app-only visibility
    const toolsList = await client.rpc('tools/list');
    const byName = new Map(toolsList.result.tools.map(t => [t.name, t]));
    assert.equal(byName.get('codex_start')._meta.ui.resourceUri, 'ui://codex-bridge/monitor.html');
    assert.deepEqual(
      byName.get('codex_start')._meta['com.google.antigravity/ui'].entrypoints,
      [
        { type: 'aux_pane', title: 'Codex Live' },
        { type: 'global', title: 'Codex Live' },
      ],
    );
    assert.deepEqual(byName.get('app_get_state')._meta.ui.visibility, ['app']);
    assert.deepEqual(byName.get('app_refresh_quota')._meta.ui.visibility, ['app']);
    assert.deepEqual(byName.get('app_refresh_quota').inputSchema, { type: 'object', properties: {} });
    assert.equal(byName.get('app_get_state').inputSchema.properties.detail_only.type, 'boolean');
    assert.equal(byName.get('app_get_state').inputSchema.properties.wait_ms.default, 0);
    assert.deepEqual(byName.get('app_compact_thread')._meta.ui.visibility, ['app']);
    assert.equal(byName.get('codex_compact').inputSchema.properties.wait_timeout_ms.default, 120000);
    assert.match(byName.get('codex_compact').description, /CONTEXT_CRITICAL/);
    assert.ok(byName.get('codex_start').inputSchema.properties.reasoning_effort.enum.includes('ultra'));
    const tiers = ['auto', 'default', 'standard', 'priority', 'fast', 'ultrafast'];
    assert.deepEqual(byName.get('codex_start').inputSchema.properties.service_tier.enum, tiers);
    const update = byName.get('app_update_settings').inputSchema;
    assert.equal(update.additionalProperties, false);
    assert.deepEqual(update.properties.service_tier.enum, ['inherit', ...tiers]);
    assert.ok(update.properties.reasoning_effort.enum.includes('inherit'));
    assert.ok(update.properties.policy_mode.enum.includes('inherit'));
    assert.equal(update.properties.reset.type, 'boolean');
    assert.equal(update.properties.label.type, 'string');
    assert.equal(byName.get('app_get_state').inputSchema.properties.workspace_key.type, 'string');
    assert.ok(byName.get('codex_start').inputSchema.properties.resume_thread_id);
    assert.equal(byName.get('codex_start').inputSchema.properties.conversation_id.type, 'string');
    assert.equal(byName.get('codex_start').inputSchema.properties.conversation_title.type, 'string');
    assert.deepEqual(byName.get('app_kill_run')._meta.ui.visibility, ['app']);
    assert.deepEqual(byName.get('app_clear_finished')._meta.ui.visibility, ['app']);
    for (const name of ['app_get_settings', 'app_update_settings']) {
      assert.deepEqual(byName.get(name)._meta.ui.visibility, ['app']);
      const schema = byName.get(name).inputSchema;
      assert.deepEqual(schema.required ?? [], []);
      assert.deepEqual(schema.properties.scope.enum, ['global', 'workspace', 'conversation']);
      for (const field of ['cwd', 'workspace_key', 'conversation_id', 'thread_id', 'run_id']) {
        assert.equal(schema.properties[field].type, 'string');
      }
      assert.equal(schema.properties.thread_id.minLength, 1);
    }

    // 4. codex_start({}) opens monitor mode without spawning
    const monitorRes = await client.rpc('tools/call', { name: 'codex_start', arguments: {} });
    assert.equal(monitorRes.result.structuredContent.action, 'monitor');
    assert.equal(monitorRes.result.structuredContent.runs.length, 0);

    // 5. codex_start with prompt returns fast, streams via app_get_state, finishes via codex_wait
    const startRes = await client.rpc('tools/call', {
      name: 'codex_start',
      arguments: { prompt: 'Run test job', cwd: tmpDir, title: 'Live streaming job',
        conversation_id: 'conversation-a', conversation_title: 'Release validation', service_tier: 'fast' },
    });
    assert.equal(startRes.result.structuredContent.action, 'started');
    assert.match(startRes.result.content[0].text, /effort=medium \| speed=priority/);
    const runId = startRes.result.structuredContent.activeRunId;
    assert.ok(runId);

    const waitRes = await client.rpc('tools/call', {
      name: 'codex_wait',
      arguments: { run_id: runId, wait_timeout_ms: 5000 },
    });
    assert.equal(waitRes.result.isError, undefined);
    assert.equal(waitRes.result.structuredContent.timedOutWaiting, false);
    assert.equal(waitRes.result.structuredContent.run.status, 'completed');
    assert.equal(waitRes.result.structuredContent.run.serviceTier, 'priority');
    assert.match(waitRes.result.content[0].text, /speed=priority/);
    assert.equal(waitRes.result.structuredContent.run.threadId, 'thr-test-001');
    assert.equal(waitRes.result.structuredContent.run.conversationId, 'conversation-a');
    assert.equal(waitRes.result.structuredContent.run.conversationTitle, 'Release validation');
    assert.deepEqual(waitRes.result.structuredContent.run.filesChanged, [{ path: 'src/demo.js', kind: 'add' }]);
    assert.match(waitRes.result.content[0].text, /Task finished cleanly\./);
    assert.match(waitRes.result.content[0].text, /1\.2k in \(67% cached\) · 42 out/);

    // app_get_state cursor pagination
    const state1 = await client.rpc('tools/call', {
      name: 'app_get_state',
      arguments: { selected_run_id: runId, after_seq: 0, limit: 2 },
    });
    assert.equal(state1.result.structuredContent.events.length, 2);
    assert.equal(state1.result.structuredContent.runs[0].conversationTitle, 'Release validation');
    assert.equal(state1.result.structuredContent.hostSupportsAuxPane, true);
    assert.equal(state1.result.structuredContent.hasMore, true);
    const state2 = await client.rpc('tools/call', {
      name: 'app_get_state',
      arguments: { selected_run_id: runId, after_seq: state1.result.structuredContent.nextSeq, limit: 100 },
    });
    assert.ok(state2.result.structuredContent.events.length > 0);
    assert.equal(state2.result.structuredContent.hasMore, false);

    // 6. mode='review' without prompt starts read-only review run
    const revStart = await client.rpc('tools/call', {
      name: 'codex_start',
      arguments: { mode: 'review', cwd: tmpDir, focus: 'concurrency', resume_thread_id: 'thr-test-001' },
    });
    assert.equal(revStart.result.structuredContent.action, 'started');
    const revWait = await client.rpc('tools/call', {
      name: 'codex_wait',
      arguments: { run_id: revStart.result.structuredContent.activeRunId, wait_timeout_ms: 5000 },
    });
    assert.equal(revWait.result.structuredContent.run.sandbox, 'read-only');
    assert.equal(revWait.result.structuredContent.run.reasoningEffort, 'high');
    assert.equal(revWait.result.structuredContent.run.status, 'completed');
    assert.equal(revWait.result.structuredContent.run.resumedFromThreadId, 'thr-test-001');

    // 7. Hanging process: wait checkpoint returns timedOutWaiting without killing, then app_kill_run stops it
    const hangStart = await client.rpc('tools/call', {
      name: 'codex_start',
      arguments: { prompt: 'HANG_FOREVER', cwd: tmpDir },
    });
    const hangId = hangStart.result.structuredContent.activeRunId;
    const checkpoint = await client.rpc('tools/call', {
      name: 'codex_wait',
      arguments: { run_id: hangId, wait_timeout_ms: 80 },
    });
    assert.equal(checkpoint.result.structuredContent.timedOutWaiting, true);
    assert.equal(checkpoint.result.structuredContent.run.status, 'running');
    assert.equal(checkpoint.result.isError, undefined);

    const killRes = await client.rpc('tools/call', {
      name: 'app_kill_run',
      arguments: { run_id: hangId },
    });
    assert.equal(killRes.result.structuredContent.killed, true);
    assert.equal(killRes.result.structuredContent.run.status, 'killed');

    // 8. app_clear_finished clears completed/killed runs
    const clearRes = await client.rpc('tools/call', { name: 'app_clear_finished', arguments: {} });
    assert.equal(clearRes.result.structuredContent.clearedCount, 3);
    assert.equal(clearRes.result.structuredContent.runs.length, 0);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

const call = (store, name, args, client) => dispatch(store, 'tools/call', { name, arguments: args }, client);

test('app_get_state returns the entire selected dialogue without paging history or mixing workspaces', async () => {
  const store = new RunStore();
  const ids = [];
  for (let i = 0; i < 20; i++) {
    const run = store.createRun({ title: 'Task', prompt: 'Prompt ' + i, cwd: 'E:\\App', model: 'fixture',
      conversationId: i === 19 ? null : 'host', threadId: 'cli-' + i, resumedFromThreadId: i === 19 ? 'cli-18' : null });
    ids.push(run.runId);
    for (let j = 0; j < 500; j++) store.addEvent(run.runId, {
      kind: 'command', status: 'completed', data: { command: 'npm test', output: 'verbose output' },
    });
    store.recordSteer(run.runId, 'Note ' + i);
    store.addEvent(run.runId, { kind: 'file_change', data: { changes: [{ kind: 'add', path: 'file-' + i }] } });
    store.finishRun(run.runId, { status: 'completed', finalOutput: 'Reply ' + i });
  }
  store.createRun({ title: 'Other', cwd: 'E:\\Other', conversationId: 'host', prompt: 'unrelated' });
  const args = { selected_run_id: ids.at(-1), detail_only: true };
  const state = (await call(store, 'app_get_state', args)).structuredContent;
  assert.equal(state.events.length, 0);
  assert.equal(state.nextSeq, 0);
  assert.equal(state.threadTurns.length, 20);
  assert.ok(Buffer.byteLength(JSON.stringify(state.threadTurns)) <= 220 * 1024);
  assert.doesNotMatch(JSON.stringify(state.threadTurns), /verbose output|unrelated/);
  for (const [i, id] of ids.entries()) {
    const turn = state.threadTurns.find(d => d.runId === id);
    assert.equal(turn.prompt, 'Prompt ' + i);
    assert.equal(turn.finalOutput, 'Reply ' + i);
    assert.equal(turn.steeredMessages[0].text, 'Note ' + i);
    assert.equal(turn.filesChanged[0].path, 'file-' + i);
    assert.equal(turn.commandCount, 500);
  }
  const events = (await call(store, 'app_get_state', { selected_run_id: ids[0], after_seq: 1, limit: 200 })).structuredContent;
  assert.equal(events.events.length, 200);
  assert.equal(events.events[0].data.output, 'verbose output');
  assert.equal(events.hasMore, true);
});

test('state seeds quota from rollout once and manual refresh is single-flight and throttled', async t => {
  const { store, invoke } = composerFixture(t);
  const now = new Date();
  const home = process.env.CODEX_HOME;
  const sessions = path.join(home, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'));
  fs.mkdirSync(sessions, { recursive: true });
  const token = { type: 'event_msg', timestamp: now.toISOString(), payload: {
    type: 'token_count', rate_limits: { plan_type: 'pro', primary: { used_percent: 23, window_minutes: 300 } },
  } };
  fs.writeFileSync(path.join(sessions, 'rollout-fixture.jsonl'), JSON.stringify(token) + '\n', { flag: 'wx' });
  const state = await invoke('app_get_state', {});
  assert.equal(state.quota.primary.remainingPercent, 77);
  assert.equal(state.quota.source, 'rollout');
  assert.deepEqual(state.threadTurns, []);
  assert.equal(fs.existsSync(path.join(home, 'requests.jsonl')), false);
  const results = await Promise.all(Array.from({ length: 6 }, () => invoke('app_refresh_quota', {})));
  assert.ok(results.every(r => r.quota.primary.remainingPercent === 84));
  assert.equal((await invoke('app_refresh_quota', {})).throttled, true);
  assert.equal((await invoke('app_get_state', {})).quota.planType, 'pro');
  assert.equal(JSON.parse(fs.readFileSync(path.join(store.dataDir, 'quota.json'))).primary.usedPercent, 16);
  const requests = fs.readFileSync(path.join(home, 'requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(requests.map(r => r.method), ['initialize', 'initialized', 'account/rateLimits/read']);
});

function compactFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-context-'));
  const home = path.join(dir, 'codex-home');
  fs.mkdirSync(home);
  const oldEnv = { CODEX_HOME: process.env.CODEX_HOME, CODEX_CLI_PATH: process.env.CODEX_CLI_PATH };
  process.env.CODEX_HOME = home;
  process.env.CODEX_CLI_PATH = path.join(__dirname, 'helpers', 'compact-app-server.cjs');
  const store = new RunStore({ dataDir: path.join(dir, 'bridge') });
  t.after(() => {
    store.close();
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return { store, dir, home };
}

function composerFixture(t) {
  const { store, dir } = compactFixture(t);
  const previous = process.env.CODEX_BRIDGE_TRANSPORT;
  process.env.CODEX_BRIDGE_TRANSPORT = 'app-server';
  process.env.CODEX_CLI_PATH = path.join(__dirname, 'helpers', 'run-app-server.cjs');
  t.after(async () => {
    for (const run of store.listRuns()) {
      if (run.status === 'running' && !run.externalReadOnly) await call(store, 'codex_kill', { run_id: run.runId });
    }
    if (previous === undefined) delete process.env.CODEX_BRIDGE_TRANSPORT;
    else process.env.CODEX_BRIDGE_TRANSPORT = previous;
  });
  const invoke = async (name, args) => (await call(store, name, args)).structuredContent;
  async function waitForSteer(runId) {
    const start = Date.now();
    let run = store.getRun(runId);
    while (!run.canSteer && run.status === 'running' && Date.now() - start < 5000) {
      await store.waitForChange(runId, run.eventCount, 100);
      run = store.getRun(runId);
    }
    assert.equal(run.canSteer, true, run.error || run.stderr);
    return run;
  }
  return { store, invoke, cwd: dir, waitForSteer };
}

test('composer tools are app-only, validate arguments and refuse running external and peer turns', async t => {
  const { store, dir } = compactFixture(t);
  const { tools } = await dispatch(store, 'tools/list', {});
  for (const name of ['app_send_message', 'app_cancel_queued']) {
    const tool = tools.find(entry => entry.name === name);
    assert.deepEqual(tool._meta.ui.visibility, ['app']);
    assert.equal(tool.inputSchema.additionalProperties, false);
    await assert.rejects(call(store, name, {}), { code: -32602 });
  }
  for (const args of [{ prompt: '  ' }, { prompt: 'x', delivery: 'other' }, { prompt: 'x', invalid: 1 },
    { prompt: 'x', run_id: 'missing' }]) {
    await assert.rejects(call(store, 'app_send_message', args), { code: -32602 });
  }
  const peer = new RunStore({ dataDir: store.dataDir });
  t.after(() => peer.close());
  const owner = peer.createRun({ cwd: dir, resumedFromThreadId: 'busy' });
  peer.setRunSteerable(owner.runId, true);
  store.upsertExternal({ runId: 'ext-cli', threadId: 'cli', cwd: dir, status: 'running',
    startedAt: Date.now(), eventCount: 0, filesChanged: [] }, []);
  for (const target of [{ run_id: 'ext-cli' }, { thread_id: 'busy' }, { run_id: owner.runId }]) {
    const result = await call(store, 'app_send_message', { ...target, prompt: 'skip', delivery: 'queue' });
    assert.ok(result.isError);
    assert.deepEqual(result.structuredContent, { action: 'blocked', reason: 'EXTERNAL_RUNNING' });
  }
  assert.equal(store.listRuns().length, 2);
});

test('composer starts and resumes user turns with current scoped settings and aligns the next Gemini dispatch', async t => {
  const { store, cwd, invoke } = composerFixture(t);
  const fresh = await invoke('app_send_message', { workspace_key: cwd, conversation_id: 'topic',
    conversation_title: 'Test topic', prompt: '  first message  ', sandbox: 'read-only' });
  assert.equal(fresh.action, 'started');
  assert.equal(fresh.run.trigger, 'user');
  assert.equal(fresh.run.prompt, 'first message');
  const original = (await invoke('codex_wait', { run_id: fresh.activeRunId, wait_timeout_ms: 5000 })).run;
  assert.equal(original.status, 'completed');
  await invoke('app_update_settings', { scope: 'global', model: 'gpt-6.3-astra' });
  await invoke('app_update_settings', { scope: 'workspace', cwd, service_tier: 'fast' });
  await invoke('app_update_settings', { run_id: original.runId, scope: 'conversation', reasoning_effort: 'high' });
  const resumed = await invoke('app_send_message', { run_id: original.runId, prompt: 'check again' });
  assert.equal(resumed.run.resumedFromThreadId, original.threadId);
  assert.equal(resumed.run.conversationTitle, 'Test topic');
  assert.equal(resumed.run.conversationId, 'topic');
  assert.equal(resumed.run.sandbox, 'read-only');
  assert.equal(resumed.run.trigger, 'user');
  assert.deepEqual([resumed.run.model, resumed.run.serviceTier, resumed.run.reasoningEffort], ['gpt-6.3-astra', 'priority', 'high']);
  assert.equal(resumed.run.configSource.settingsScope, 'conversation');
  assert.equal((await store.waitForRun(resumed.activeRunId, 5000)).run.status, 'completed');
  assert.equal(store.findRecentUserTurns({ cwd, conversationId: 'unrelated' }).length, 0);
  assert.equal(store.findRecentUserTurns({ cwd, conversationId: 'topic' }).length, 2);
  const dispatch = await call(store, 'codex_start', { prompt: 'verify', resume_thread_id: original.threadId });
  assert.match(dispatch.content[0].text, /Note \[USER_TURNS\].*2 direct turn.*"check again".*authoritative/);
  assert.deepEqual(dispatch.structuredContent.recentUserTurns.map(turn => turn.runId), [resumed.activeRunId, original.runId]);
  assert.deepEqual(store.findRecentUserTurns({ threadId: original.threadId }), []);
  assert.equal((await store.waitForRun(dispatch.structuredContent.activeRunId, 5000)).run.status, 'completed');
});

test('composer steering reaches the live app-server once and surfaces in Gemini checkpoints, status and final output', async t => {
  const { store, invoke, cwd, waitForSteer } = composerFixture(t);
  const { activeRunId: run_id } = await invoke('codex_start', { cwd, prompt: 'HOLD running' });
  const { threadId } = await waitForSteer(run_id);
  const prompt = 'use native libraries';
  const result = await invoke('app_send_message', { thread_id: threadId, prompt });
  assert.deepEqual(result, { action: 'steered', activeRunId: run_id, threadId, delivery: 'steered' });
  for (const name of ['codex_status', 'codex_wait']) {
    const checkpoint = await call(store, name, name === 'codex_wait' ? { run_id, wait_timeout_ms: 0 } : { run_id });
    assert.match(checkpoint.content[0].text, /User mid-turn guidance \(1\):\n- use native libraries/);
    assert.equal(checkpoint.structuredContent.steeredMessages[0].text, prompt);
  }
  await assert.rejects(invoke('app_send_message', { run_id, prompt: 'reject', delivery: 'steer' }),
    { code: -32602, message: 'mock steer rejected' });
  assert.deepEqual(store.listQueued(threadId), []);
  await invoke('app_send_message', { run_id, prompt: 'finish', delivery: 'steer' });
  const waited = await call(store, 'codex_wait', { run_id, wait_timeout_ms: 5000 });
  assert.equal(waited.structuredContent.run.status, 'completed');
  assert.match(waited.content[0].text, /User mid-turn guidance \(2\):\n- use native libraries\n- finish/);
  assert.deepEqual(store.getEvents(run_id).events.filter(e => e.kind === 'user_steer').map(e => e.data.text), [prompt, 'finish']);
});

test('composer drains FIFO after completion including pre-ID queue, cancellation and auto fallback on rejection', async t => {
  const { store, invoke, cwd, waitForSteer } = composerFixture(t);
  const { activeRunId: run_id } = await invoke('codex_start', { cwd, prompt: 'HOLD build', conversation_id: 'topic' });
  const send = (prompt, delivery) => invoke('app_send_message', { run_id, prompt, delivery });
  const early = await send('HOLD next', 'queue');
  assert.equal(early.queuedItem.queueKey, 'run:' + run_id);
  const { threadId } = await waitForSteer(run_id);
  const cancel = await send('remove', 'queue');
  assert.equal((await send('reject', 'auto')).action, 'queued');
  const queue = async () => (await invoke('app_get_state', { selected_run_id: run_id })).queuedMessages;
  assert.deepEqual((await queue()).map(item => item.prompt), ['HOLD next', 'remove', 'reject']);
  const queue_id = cancel.queuedItem.id;
  assert.deepEqual(await invoke('app_cancel_queued', { queue_id }), { cancelled: true, queueId: queue_id });
  assert.equal((await invoke('app_cancel_queued', { queue_id })).cancelled, false);
  await invoke('app_update_settings', { scope: 'conversation', run_id, reasoning_effort: 'high' });
  await send('finish', 'steer');
  await store.waitForRun(run_id, 5000);
  const next = store.findActiveRunForThread(threadId);
  assert.equal(next.trigger, 'user');
  assert.equal(next.prompt, 'HOLD next');
  assert.equal(next.reasoningEffort, 'high');
  assert.equal(next.resumedFromThreadId, threadId);
  assert.deepEqual((await queue()).map(item => item.prompt), ['reject']);
  await waitForSteer(next.runId);
  await send('finish', 'steer');
  await store.waitForRun(next.runId, 5000);
  const last = store.findLatestRunByThread(threadId);
  assert.equal(last.prompt, 'reject');
  assert.equal(last.trigger, 'user');
  assert.equal((await store.waitForRun(last.runId, 5000)).run.threadId, threadId);
  assert.deepEqual(await queue(), []);
  assert.equal(store.listRuns().length, 3);
});

test('composer queues automatically under exec and follows the thread ID returned by the CLI on resume', async t => {
  const { store, dir: cwd } = compactFixture(t);
  process.env.CODEX_CLI_PATH = createFakeCodexFixture(cwd);
  const { activeRunId } = (await call(store, 'codex_start', { cwd, resume_thread_id: 'old-id', prompt: 'build' })).structuredContent;
  const msg = await call(store, 'app_send_message', { thread_id: 'old-id', prompt: 'verify' });
  assert.equal(msg.structuredContent.action, 'queued');
  const { run } = await store.waitForRun(activeRunId, 5000);
  assert.equal(run.threadId, 'thr-test-001');
  const next = store.findLatestRunByThread(run.threadId);
  assert.equal(next.resumedFromThreadId, run.threadId);
  assert.equal(next.trigger, 'user');
  assert.equal(next.prompt, 'verify');
  assert.equal((await store.waitForRun(next.runId, 5000)).run.status, 'completed');
  assert.deepEqual(store.listQueued('old-id'), []);
});

test('composer leaves pending messages visible and cancellable after failure, stop or timeout', async t => {
  const { store, dir } = compactFixture(t);
  for (const status of ['failed', 'killed', 'timed_out']) {
    const { runId } = store.createRun({ threadId: status, cwd: dir });
    const result = await call(store, 'app_send_message', { run_id: runId, prompt: 'must wait' });
    assert.equal(result.structuredContent.action, 'queued');
    store.finishRun(runId, { status });
    const { queuedMessages } = (await call(store, 'app_get_state', { selected_run_id: runId })).structuredContent;
    assert.equal(queuedMessages[0].prompt, 'must wait');
    assert.equal(store.findActiveRunForThread(status), null);
    assert.ok(store.cancelQueued(queuedMessages[0].id));
  }
});

function rolloutFile(home, threadId) {
  const date = new Date();
  const day = path.join(home, 'sessions', String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'));
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, 'rollout-test-' + threadId + '.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: threadId } }) + '\n', { flag: 'wx' });
  return file;
}

test('fresh starts suggest a matching healthy thread without resuming it, even before the watcher polls', async t => {
  const { store, dir, home } = compactFixture(t);
  process.env.CODEX_CLI_PATH = createFakeCodexFixture(dir);
  const threadId = 'warm';
  const { runId } = store.createRun({ cwd: dir, conversationId: 'topic', threadId, title: 'Earlier work' });
  store.updateRunContext(runId, computeContextTelemetry({ usedTokens: 960, windowTokens: 1000, updatedAt: 1 }));
  store.finishRun(runId, { status: 'completed' });
  const file = rolloutFile(home, threadId);
  const tokens = (file, total_tokens, timestamp) => fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', timestamp,
    payload: { type: 'token_count', info: { last_token_usage: { total_tokens }, model_context_window: 1000 } } }) + '\n');
  const args = { cwd: path.relative(process.cwd(), dir), conversation_id: ' topic ' };
  assert.equal((await call(store, 'codex_start', args)).structuredContent.reusableThread, undefined);
  tokens(file, 450);
  const start = await call(store, 'codex_start', { ...args, prompt: 'new task' });
  const done = await call(store, 'codex_wait', { run_id: start.structuredContent.activeRunId });
  assert.equal(done.structuredContent.run.status, 'completed');
  assert.equal(done.structuredContent.run.resumedFromThreadId, null);
  assert.deepEqual(start.structuredContent.reusableThread,
    { threadId, runId, title: 'Earlier work', usedPercent: 45, status: 'normal' });
  assert.match(start.content[0].text, /Tip \[THREAD_REUSE\].*warm, 45% context.*resume_thread_id="warm"/);
  // The new run has an older, healthy rollout but a critical estimate. The
  // original candidate has also filled up since the first dispatch.
  store.updateRunContext(start.structuredContent.activeRunId,
    computeContextTelemetry({ usedTokens: 970, windowTokens: 1000, source: 'estimate' }));
  tokens(rolloutFile(home, done.structuredContent.run.threadId), 300, new Date(1).toISOString());
  tokens(file, 920);
  const second = await call(store, 'codex_start', { ...args, prompt: 'another task' });
  await call(store, 'codex_wait', { run_id: second.structuredContent.activeRunId });
  assert.equal(second.structuredContent.reusableThread, undefined);
});

test('fresh starts skip busy, failed, ephemeral, unhealthy and handoff threads', async t => {
  const { store, dir } = compactFixture(t);
  process.env.CODEX_CLI_PATH = createFakeCodexFixture(dir);
  const seed = (threadId, status, context) => {
    const { runId } = store.createRun({ cwd: dir, conversationId: 'topic', threadId, ephemeral: threadId === 'temporary' });
    if (context) store.updateRunContext(runId, computeContextTelemetry({ windowTokens: 1000, ...context }));
    if (status !== 'running') store.finishRun(runId, { status });
  };
  seed('busy', 'completed');
  seed('busy', 'running');
  seed('failed', 'completed');
  seed('failed', 'failed');
  seed('temporary', 'completed');
  seed('warning', 'completed', { usedTokens: 700 });
  seed('critical', 'completed', { usedTokens: 900 });
  seed('handoff', 'completed', { usedTokens: 650, compactionCount: 1, afterCompactTokens: 650 });
  const start = await call(store, 'codex_start', { cwd: dir, conversation_id: 'topic', prompt: 'new task' });
  const done = await call(store, 'codex_wait', { run_id: start.structuredContent.activeRunId });
  assert.equal(done.structuredContent.run.status, 'completed');
  assert.equal(start.structuredContent.reusableThread, undefined);
  assert.doesNotMatch(start.content[0].text, /THREAD_REUSE/);
});

test('compact, wait and status recommend handoff after high post-compaction usage or repeated compactions', async t => {
  const { store, dir } = compactFixture(t);
  const threadId = 'full';
  const { runId } = store.createRun({ cwd: dir, threadId });
  store.finishRun(runId, { status: 'completed' });
  fs.writeFileSync(path.join(dir, 'mock-app-server.json'), JSON.stringify({ last: { totalTokens: 167960 } }), { flag: 'wx' });
  const check = result => {
    assert.equal(result.structuredContent.context.handoffRecommended, true);
    assert.match(result.structuredContent.contextAdvisory, /CONTEXT_HANDOFF_RECOMMENDED/);
    assert.match(result.content[0].text, /CONTEXT_HANDOFF_RECOMMENDED/);
    assert.doesNotMatch(result.content[0].text, /Continue by resuming/);
  };
  const compact = await call(store, 'codex_compact', { thread_id: threadId });
  assert.equal(compact.structuredContent.context.usedPercent, 65);
  check(compact);
  const run_id = compact.structuredContent.activeRunId;
  store.updateRunContext(run_id, computeContextTelemetry({ usedTokens: 700, windowTokens: 1000,
    compactionCount: 2, afterCompactTokens: 300, source: 'app_server' }));
  for (const name of ['codex_wait', 'codex_status']) check(await call(store, name, { run_id }));
});

test('wait, status and resumed start surface exact warning/critical pressure before the watcher polls', async t => {
  const { store, dir, home } = compactFixture(t);
  const threadId = 'thr-test-001';
  const { runId } = store.createRun({ model: 'gpt-6.2-astra', cwd: dir });
  store.addEvent(runId, { kind: 'thread_started', data: { threadId } });
  store.finishRun(runId, { status: 'completed' });
  const file = rolloutFile(home, threadId);
  process.env.CODEX_CLI_PATH = createFakeCodexFixture(dir);
  let latestId = runId;
  for (const [used, advisory] of [[700, 'CONTEXT_WARNING'], [850, 'CONTEXT_CRITICAL']]) {
    fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(),
      payload: { type: 'token_count', info: { last_token_usage: { total_tokens: used }, model_context_window: 1000 } } }) + '\n');
    for (const name of ['codex_wait', 'codex_status']) {
      const result = await call(store, name, { run_id: latestId });
      assert.match(result.content[0].text.split('\n')[0], new RegExp(advisory));
      assert.match(result.content[0].text, /Context: /);
      assert.equal(result.structuredContent.context.source, 'rollout');
      assert.equal(result.structuredContent.context.usedTokens, used);
      assert.ok(result.structuredContent.contextAdvisory.includes('codex_compact({"thread_id":"thr-test-001"})'));
    }
    const start = await call(store, 'codex_start', { resume_thread_id: threadId, prompt: 'continue', cwd: dir });
    assert.match(start.content[0].text, new RegExp(advisory));
    assert.equal(start.structuredContent.context.usedTokens, used);
    latestId = start.structuredContent.activeRunId;
    assert.equal((await call(store, 'codex_wait', { run_id: latestId })).structuredContent.run.status, 'completed');
  }
  assert.equal((await call(store, 'codex_status', { run_id: runId })).structuredContent.context.usedTokens, 700);
});

test('both compaction tools validate targets, reject busy threads, and compact a finished external CLI thread', async t => {
  const { store, dir } = compactFixture(t);
  const threadId = 'thread-external-test';
  const runId = 'ext-' + threadId;
  const external = { runId, threadId, source: 'external', mode: 'exec', cwd: dir,
    conversationId: 'topic-17', conversationTitle: 'Release review', model: 'gpt-6.2-astra',
    reasoningEffort: 'high', serviceTier: 'priority', startedAt: Date.now() - 10_000, finishedAt: null,
    status: 'running', filesChanged: [], eventCount: 0, durationMs: 0 };
  store.upsertExternal(external, []);
  for (const name of ['codex_compact', 'app_compact_thread']) {
    await assert.rejects(call(store, name, { run_id: 'missing' }), { code: -32602 });
    await assert.rejects(call(store, name, { thread_id: '--invalid' }), { code: -32602 });
    const busy = await call(store, name, { thread_id: threadId });
    assert.equal(busy.isError, true);
    assert.deepEqual(busy.structuredContent, { run: null, errorCode: 'THREAD_BUSY' });
  }
  store.upsertExternal({ ...external, status: 'completed', finishedAt: Date.now() - 5000 }, []);
  const app = (await call(store, 'app_compact_thread', { run_id: runId })).structuredContent;
  assert.equal(app.action, 'compacting');
  assert.equal(app.run.threadId, threadId);
  assert.equal(app.run.title, '手动压缩上下文');
  assert.equal(app.run.cwd, dir);
  assert.equal(app.run.serviceTier, 'priority');
  assert.equal(app.run.reasoningEffort, 'high');
  assert.equal(app.run.conversationId, 'topic-17');
  assert.equal(app.run.conversationTitle, 'Release review');
  const duplicate = await call(store, 'codex_compact', { thread_id: threadId });
  assert.equal(duplicate.structuredContent.errorCode, 'THREAD_BUSY');
  assert.equal((await call(store, 'codex_wait', { run_id: app.activeRunId })).structuredContent.run.status, 'completed');

  const sync = await call(store, 'codex_compact', { run_id: app.activeRunId, conversation_title: 'Updated title' });
  assert.equal(sync.isError, undefined);
  const result = sync.structuredContent;
  assert.equal(result.action, 'compacted');
  assert.equal(result.timedOutWaiting, false);
  assert.equal(result.threadId, threadId);
  assert.equal(result.run.title, 'Gemini 触发上下文压缩');
  assert.equal(result.run.conversationTitle, 'Updated title');
  assert.equal(result.context.source, 'app_server');
  assert.equal(result.context.usedTokens, 36700);
  assert.equal(result.context.compactionCount, 2);
  assert.match(sync.content[0].text, /thread-external-test/);
  const asyncStart = await call(store, 'codex_compact', { thread_id: threadId, wait_timeout_ms: 0 });
  assert.match(asyncStart.content[0].text, /codex_wait/);
  const waited = await call(store, 'codex_wait', { run_id: asyncStart.structuredContent.activeRunId });
  assert.equal(waited.structuredContent.run.status, 'completed');
  assert.equal(waited.structuredContent.context.compactionCount, 3);
});

test('an ephemeral thread identifier cannot be used to compact a temporary session', async t => {
  const { store } = compactFixture(t);
  const threadId = 'temporary-thread';
  const { runId } = store.createRun({ ephemeral: true, model: 'gpt-6.2-astra' });
  store.addEvent(runId, { kind: 'thread_started', data: { threadId } });
  store.addEvent(runId, { kind: 'turn_completed', data: { usage: { input_tokens: 230000, output_tokens: 500 } } });
  store.finishRun(runId, { status: 'completed' });
  for (const name of ['codex_wait', 'codex_status']) {
    const response = await call(store, name, { run_id: runId });
    assert.equal(response.structuredContent.context.status, 'critical');
    assert.match(response.structuredContent.contextAdvisory, /Start a fresh Codex thread/);
  }
  await assert.rejects(call(store, 'codex_compact', { run_id: runId }), { code: -32602 });
  await assert.rejects(call(store, 'app_compact_thread', { thread_id: threadId }), { code: -32602 });
});

test('scoped settings distinguish raw, inherited and effective values and reject unbound edits', async t => {
  const { store } = compactFixture(t);
  const get = async args => (await call(store, 'app_get_settings', args)).structuredContent;
  const save = async args => (await call(store, 'app_update_settings', args)).structuredContent;
  const initial = await get({});
  assert.equal(initial.scope, 'global');
  assert.equal(initial.target.canTargetConversation, false);
  assert.equal(initial.target.canTargetWorkspace, false);
  for (const args of [{ scope: 'invalid' }, { scope: 'workspace' }, { scope: 'conversation', cwd: '/app' },
    { scope: 'conversation', conversation_id: 'alone' }, { scope: 'conversation', thread_id: ' ' },
    { scope: 'workspace', run_id: 'missing' }]) {
    await assert.rejects(get(args), { code: -32602 });
    await assert.rejects(save({ ...args, model: 'unexpected' }), { code: -32602 });
  }
  for (const field of ['model', 'reasoning_effort', 'service_tier', 'policy_mode']) {
    await assert.rejects(save({ scope: 'global', [field]: 'inherit' }), { code: -32602 });
  }
  assert.deepEqual(await get({}), initial);
  await assert.rejects(save({ conversation_id: 'unbound', model: 'unexpected' }), { code: -32602 });
  await assert.rejects(save({ scope: 'workspace', cwd: '  ', model: 'unexpected' }), { code: -32602 });
  assert.deepEqual(await get({}), initial);

  const global = await save({ model: 'gpt-6.3-astra', reasoning_effort: 'ultra', service_tier: 'standard' });
  assert.equal(global.scope, 'global');
  assert.deepEqual(global.scopeSettings, global.settings);
  const target = { cwd: 'E:\\Repo\\App\\', conversation_id: '  abc  ' };
  const workspace = await save({ scope: 'workspace', ...target, label: 'App', service_tier: 'fast' });
  assert.equal(workspace.target.workspaceKey, 'e:/repo/app');
  assert.equal(workspace.target.conversationKey, 'conv:e:/repo/app::abc');
  assert.ok(workspace.target.canTargetWorkspace && workspace.target.canTargetConversation);
  assert.equal(workspace.activeScope, 'workspace');
  assert.deepEqual(workspace.inherited.model, { value: 'gpt-6.3-astra', from: 'global' });
  assert.equal((await get({ workspace_key: 'e:/repo/app' })).scope, 'workspace');
  const filter = await call(store, 'app_get_state', { workspace_key: 'e:/repo/app' });
  assert.equal(filter.structuredContent.settingsSummary.effectiveServiceTier, 'priority');

  const child = await save({ ...target, model: 'gpt-6.2-sol', reasoning_effort: 'high', label: 'Topic' });
  assert.equal(child.scope, 'conversation');
  assert.equal(child.activeScope, 'conversation');
  assert.deepEqual(child.scopeSettings, { model: 'gpt-6.2-sol', reasoningEffort: 'high', serviceTier: 'inherit',
    policyMode: 'inherit', updatedAt: child.settings.updatedAt });
  assert.deepEqual(child.fieldScopes, { model: 'conversation', reasoningEffort: 'conversation',
    serviceTier: 'workspace', policyMode: 'global' });
  assert.deepEqual(child.inherited.serviceTier, { value: 'priority', from: 'workspace' });
  assert.deepEqual(child.inherited.reasoningEffort, { value: 'ultra', from: 'global' });
  assert.deepEqual(child.scopePreview, child.effectivePreview);
  for (const [scope, tier] of [['global', 'default'], ['workspace', 'priority']]) {
    const inspected = await get({ ...target, scope });
    assert.equal(inspected.scope, scope);
    assert.deepEqual(inspected.effectivePreview, child.effectivePreview);
    assert.equal(inspected.scopePreview.model, 'gpt-6.3-astra');
    assert.equal(inspected.scopePreview.serviceTier, tier);
    assert.equal(inspected.scopePreview.reasoningEffort, 'ultra');
  }
  const partial = await save({ ...target, scope: 'conversation', reasoning_effort: 'inherit' });
  assert.equal(partial.settings.reasoningEffort, 'ultra');
  assert.equal(partial.settings.model, 'gpt-6.2-sol');
  const inherited = await save({ ...target, scope: 'conversation', reset: true });
  assert.equal(inherited.activeScope, 'workspace');
  assert.equal(inherited.hasConversationOverride, false);
  assert.equal(inherited.hasWorkspaceOverride, true);
  assert.deepEqual(inherited.overrideKeys, { workspaces: ['e:/repo/app'], conversations: [] });
  const reset = await save({ ...target, scope: 'workspace', reset: true });
  assert.equal(reset.activeScope, 'global');
  assert.deepEqual(reset.overrideKeys, { workspaces: [], conversations: [] });
  assert.deepEqual(reset.settings, { ...global.settings, updatedAt: reset.settings.updatedAt });
});

test('editing an earlier run uses its latest persistent conversation and migrates the thread binding', async t => {
  const { store, dir } = compactFixture(t);
  const threadId = 'thread-upgrade';
  const finish = fields => {
    const { runId } = store.createRun({ threadId, cwd: dir, ...fields });
    store.finishRun(runId, { status: 'completed' });
    return runId;
  };
  const runId = finish({});
  const save = async args => (await call(store, 'app_update_settings', {
    scope: 'conversation', run_id: runId, ...args,
  })).structuredContent;
  const first = await save({ model: 'gpt-6.2-sol' });
  assert.deepEqual(first.overrideKeys.conversations, ['thread:thread-upgrade']);
  finish({ conversationId: 'upgraded', conversationTitle: 'Release review' });
  finish({ ephemeral: true, conversationId: 'temporary' });
  const second = await save({ reasoning_effort: 'high' });
  const key = 'conv:' + first.target.workspaceKey + '::upgraded';
  assert.equal(second.target.conversationLabel, 'Release review');
  assert.equal(second.target.conversationKey, key);
  assert.deepEqual(second.overrideKeys.conversations, [key]);
  assert.equal(second.scopeSettings.model, 'gpt-6.2-sol');
  assert.equal(second.scopeSettings.reasoningEffort, 'high');
  const state = (await call(store, 'app_get_state', { selected_run_id: runId })).structuredContent;
  assert.equal(state.settingsSummary.targetConversationKey, key);
  assert.equal(state.settingsSummary.effectiveEffort, 'high');
  const legacy = finish({ resumedFromThreadId: threadId });
  const resumed = await call(store, 'app_get_settings', { run_id: legacy });
  assert.equal(resumed.structuredContent.target.conversationKey, key);
  assert.equal(resumed.structuredContent.settings.model, 'gpt-6.2-sol');
  assert.deepEqual((await save({ reset: true })).overrideKeys.conversations, []);
});

test('relative dispatch paths and immediate peer resumes resolve the same workspace and conversation', async t => {
  const { store, dir } = compactFixture(t);
  const peer = new RunStore({ dataDir: store.dataDir });
  t.after(() => peer.close());
  process.env.CODEX_CLI_PATH = createFakeCodexFixture(dir);
  const cwd = path.relative(process.cwd(), dir);
  await call(store, 'app_update_settings', { scope: 'workspace', cwd: dir, service_tier: 'priority' });
  await call(store, 'app_update_settings', { cwd, conversation_id: 'topic', model: 'scoped' });
  const dispatchAndWait = async (server, args) => {
    const start = await call(server, 'codex_start', { ...args, prompt: 'check scopes' });
    const { activeRunId, settingsSummary } = start.structuredContent;
    const done = await call(server, 'codex_wait', { run_id: activeRunId, wait_timeout_ms: 5000 });
    const { run } = done.structuredContent;
    assert.equal(run.status, 'completed', run.stderr);
    assert.deepEqual([run.cwd, run.model, run.serviceTier, run.conversationId], [dir, 'scoped', 'priority', 'topic']);
    assert.equal(settingsSummary.activeScope, 'conversation');
    return run.threadId;
  };
  const threadId = await dispatchAndWait(store, { cwd, conversation_id: 'topic' });
  await dispatchAndWait(peer, { resume_thread_id: threadId });
});

test('starts, resumes and compaction apply independent policies to each workspace and conversation', async t => {
  const { store, dir } = compactFixture(t);
  const compactBinary = process.env.CODEX_CLI_PATH;
  // Each prompt names a separate thread. Echo actual argv so a correct preview alone cannot pass.
  process.env.CODEX_CLI_PATH = path.join(dir, 'scoped-codex.cjs');
  fs.writeFileSync(process.env.CODEX_CLI_PATH, `
    const args = process.argv.slice(2);
    let prompt = '';
    process.stdin.setEncoding('utf8').on('data', data => { prompt += data; }).on('end', () => {
      console.log(JSON.stringify({ type: 'thread.started', thread_id: args[1] === 'resume' ? args.at(-2) : prompt }));
      console.log(JSON.stringify({ type: 'item.completed', item: { id: 'args', type: 'agent_message', text: JSON.stringify(args) } }));
    });
  `, { flag: 'wx' });
  const a = path.join(dir, 'one'), b = path.join(dir, 'two');
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  const save = async args => (await call(store, 'app_update_settings', args)).structuredContent;
  await save({ scope: 'global', model: 'gpt-6.3-astra', reasoning_effort: 'ultra', service_tier: 'default' });
  const ws = await save({ scope: 'workspace', cwd: a, model: 'gpt-6.2-sol', service_tier: 'priority' });
  await save({ scope: 'workspace', cwd: b, model: 'gpt-6.1-terra', reasoning_effort: 'high', policy_mode: 'default' });
  const alpha = await save({ scope: 'conversation', cwd: a, conversation_id: 'alpha',
    model: 'gpt-6.2-astra', reasoning_effort: 'low', policy_mode: 'cap' });
  const beta = await save({ scope: 'conversation', cwd: a, conversation_id: 'beta',
    reasoning_effort: 'medium', service_tier: 'standard' });
  const run = async (args, model, effort, tier, policy, scope) => {
    const result = await call(store, 'codex_start', args);
    const { activeRunId, settingsSummary } = result.structuredContent;
    const done = (await call(store, 'codex_wait', { run_id: activeRunId, wait_timeout_ms: 5000 })).structuredContent.run;
    assert.equal(done.status, 'completed', done.stderr);
    const argv = JSON.parse(done.finalOutput);
    assert.equal(argv[argv.indexOf('--model') + 1], model);
    assert.ok(argv.includes('model_reasoning_effort="' + effort + '"'));
    assert.ok(argv.includes('service_tier="' + tier + '"'));
    assert.deepEqual([done.model, done.reasoningEffort, done.serviceTier], [model, effort, tier]);
    assert.equal(settingsSummary.policyMode, policy);
    assert.equal(settingsSummary.activeScope, scope);
    assert.equal(done.configSource.settingsScope, scope);
    assert.ok(result.content[0].text.includes('Policy applied (' + scope + '): Codex '));
    return done;
  };
  const requested = { reasoning_effort: 'ultra', service_tier: 'ultrafast' };
  const first = await run({ prompt: 'one-alpha', cwd: a, conversation_id: 'alpha', ...requested },
    'gpt-6.2-astra', 'low', 'priority', 'cap', 'conversation');
  assert.equal(first.configSource.serviceTierSource, 'plugin_cap');
  assert.equal(first.configSource.serviceTierScope, 'workspace');
  assert.equal(first.configSource.effortScope, 'conversation');
  const second = await run({ prompt: 'one-beta', cwd: a, conversation_id: 'beta' },
    'gpt-6.2-sol', 'medium', 'default', 'enforce', 'conversation');
  assert.equal(second.configSource.modelScope, 'workspace');
  await run({ prompt: 'one-other', cwd: a, conversation_id: 'other' },
    'gpt-6.2-sol', 'ultra', 'priority', 'enforce', 'workspace');
  const other = await run({ prompt: 'two-alpha', cwd: b, conversation_id: 'alpha' },
    'gpt-6.1-terra', 'high', 'default', 'default', 'workspace');
  assert.equal(other.configSource.modelSource, 'plugin_default');
  const state = (await call(store, 'app_get_state', { selected_run_id: second.runId })).structuredContent;
  const summary = state.settingsSummary;
  assert.equal(summary.targetWorkspaceKey, ws.target.workspaceKey);
  assert.equal(summary.targetConversationKey, beta.target.conversationKey);
  assert.deepEqual(summary.overrideKeys, beta.overrideKeys);
  assert.ok(summary.hasWorkspaceOverride && summary.hasConversationOverride);
  assert.deepEqual([summary.effectiveModel, summary.effectiveEffort, summary.effectiveServiceTier],
    ['gpt-6.2-sol', 'medium', 'default']);
  const resumed = await run({ prompt: 'followup', resume_thread_id: first.threadId, ...requested },
    'gpt-6.2-astra', 'low', 'priority', 'cap', 'conversation');
  assert.equal(resumed.cwd, a);
  assert.equal(resumed.conversationId, 'alpha');
  const saved = await save({ scope: 'conversation', run_id: resumed.runId, model: 'gpt-6.3-astra', policy_mode: 'enforce' });
  assert.equal(saved.target.conversationKey, alpha.target.conversationKey);
  process.env.CODEX_CLI_PATH = compactBinary;
  fs.writeFileSync(path.join(a, 'mock-app-server.json'), JSON.stringify({
    model: 'gpt-6.3-astra', serviceTier: 'priority',
  }), { flag: 'wx' });
  const compact = await call(store, 'codex_compact', { thread_id: first.threadId });
  const { run: compacted } = compact.structuredContent;
  assert.equal(compacted.status, 'completed', compacted.stderr);
  assert.equal(compacted.model, 'gpt-6.3-astra');
  assert.equal(compacted.configSource.modelScope, 'conversation');
  assert.equal(compacted.configSource.serviceTierScope, 'workspace');
});

test('settings preview and monitor summaries use the catalog while a historical turn retains its own speed', async t => {
  const originalHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-preview-'));
  fs.copyFileSync(path.join(__dirname, 'browser', 'fixtures', 'models_cache.json'),
    path.join(process.env.CODEX_HOME, 'models_cache.json'), fs.constants.COPYFILE_EXCL);
  t.after(() => {
    if (originalHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalHome;
  });
  const store = new RunStore();
  const { runId } = store.createRun({ model: 'fixture-full', reasoningEffort: 'ultra', serviceTier: 'ultrafast' });
  store.finishRun(runId, { status: 'completed', exitCode: 0 });
  const saved = (await call(store, 'app_update_settings', { model: 'fixture-mini', service_tier: 'ultrafast' })).structuredContent;
  assert.equal(saved.settings.serviceTier, 'ultrafast');
  assert.equal(saved.effectivePreview.serviceTier, 'priority');
  assert.deepEqual(saved.availableModels.find(m => m.slug === 'fixture-mini').serviceTiers, ['default', 'priority']);
  assert.equal(saved.availableModels.find(m => m.slug === 'fixture-full').serviceTierMeta.ultrafast.description, 'Fixture minimum latency');
  const state = (await call(store, 'app_get_state', { selected_run_id: runId })).structuredContent;
  assert.equal(state.selectedRun.serviceTier, 'ultrafast');
  assert.deepEqual([state.settingsSummary.serviceTier, state.settingsSummary.effectiveServiceTier], ['ultrafast', 'priority']);
  const monitor = await call(store, 'codex_start', {});
  assert.match(monitor.content[0].text, /Next dispatch \[Codex fixture-mini \| effort=medium \| speed=priority\]/);
  const waited = await call(store, 'codex_wait', { run_id: runId, wait_timeout_ms: 0 });
  assert.match(waited.content[0].text, /fixture-full \| effort=ultra \| speed=ultrafast/);
});

test('state and settings requests wake the watcher without rereading unchanged snapshots or config', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-poll-io-'));
  const home = path.join(dir, 'codex');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.toml'), 'model = "fixture-model"');
  fs.writeFileSync(path.join(home, 'models_cache.json'), '[]');
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  });
  const store = new RunStore({ dataDir: dir });
  t.after(() => store.close());
  const { runId } = store.createRun({ prompt: 'fixture' });
  store.finishRun(runId, { status: 'completed' });
  const client = { markClientActive: t.mock.fn() };
  await call(store, 'app_get_state', { selected_run_id: runId }, client);
  const read = t.mock.method(fs, 'readFileSync');
  const hold = setTimeout(() => {}, 2000);
  t.after(() => clearTimeout(hold));
  await call(store, 'app_get_state', { selected_run_id: runId, after_seq: 2, wait_ms: 10 }, client);
  assert.equal((await call(store, 'app_get_settings', {}, client)).structuredContent.localConfig.model, 'fixture-model');
  await call(store, 'codex_start', {}, client);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(client.markClientActive.mock.callCount(), 4);
});

test('two stdio servers share policy, live snapshots and waits while only the owner can stop a child', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-shared-'));
  const fixture = createFakeCodexFixture(dir);
  const first = startMcpClient(dir, fixture);
  const sibling = startMcpClient(dir, fixture);
  t.after(async () => { await Promise.all([first.close(), sibling.close()]); });
  const rpc = (client, name, args = {}) => client.rpc('tools/call', { name, arguments: args });
  const payload = async (client, name, args) => {
    const response = await rpc(client, name, args);
    assert.equal(response.error, undefined, response.error?.message);
    return response.result.structuredContent;
  };
  const initial = await payload(first, 'app_get_settings');
  assert.deepEqual(initial.settings, { model: 'auto', reasoningEffort: 'auto', serviceTier: 'auto', policyMode: 'enforce', updatedAt: null });
  assert.equal(initial.effectivePreview.serviceTier, 'default');
  assert.ok(initial.availableModels.some(model => model.slug === 'gpt-6.2-sol'));
  for (const invalid of [{ model: '  ' }, { model: {} }, { reasoning_effort: 'lo' }, { policy_mode: 'lock' },
    { model: 'fixture', service_tier: 'superfast' }, { service_tier: null }, { typo: true }]) {
    assert.equal((await rpc(first, 'app_update_settings', invalid)).error.code, -32602);
  }
  assert.deepEqual((await payload(first, 'app_get_settings')).settings, initial.settings);
  assert.equal((await rpc(first, 'codex_start', { prompt: 'invalid tier', service_tier: 'turbo' })).error.code, -32602);
  const settingsPoll = payload(first, 'app_get_state', { wait_ms: 2500 });
  await first.rpc('ping'); // The state request is subscribed before the sibling saves.
  const settings = await payload(sibling, 'app_update_settings', { model: 'gpt-6.2-sol', reasoning_effort: 'high', policy_mode: 'cap', service_tier: 'fast' });
  assert.equal((await settingsPoll).settingsSummary.updatedAt, settings.settings.updatedAt);
  assert.deepEqual(await payload(first, 'app_get_settings'), settings);
  assert.equal(settings.settings.serviceTier, 'priority');
  const waiting = payload(sibling, 'app_get_state', { wait_ms: 2500 });
  const start = await rpc(first, 'codex_start', {
    prompt: 'HANG_FOREVER', cwd: dir, model: 'other', reasoning_effort: 'ultra', service_tier: 'ultrafast',
  });
  const { activeRunId, selectedRun, settingsSummary } = start.result.structuredContent;
  assert.match(start.result.content[0].text, /Policy applied: Codex .*capped/);
  assert.match(start.result.content[0].text, /speed=priority.*speed capped/);
  assert.equal(selectedRun.configSource.serviceTierSource, 'plugin_cap');
  assert.equal(selectedRun.configSource.requestedServiceTier, 'ultrafast');
  assert.equal(selectedRun.serviceTier, 'priority');
  assert.equal(selectedRun.configSource.effortSource, 'plugin_cap');
  assert.equal(selectedRun.configSource.modelSource, 'plugin_enforce');
  assert.equal(selectedRun.configSource.requestedEffort, 'ultra');
  assert.equal(selectedRun.reasoningEffort, 'high');
  assert.equal(settingsSummary.effectiveEffort, 'medium'); // Preview of a fresh exec without explicit arguments.
  assert.equal(settingsSummary.serviceTier, 'priority');
  assert.equal(settingsSummary.effectiveServiceTier, 'default'); // The ceiling does not increase the ordinary tier.
  const discovery = await waiting;
  // A settings rename may also have woken the first subscription.
  const observed = discovery.runs.length ? discovery : await payload(sibling, 'app_get_state', { wait_ms: 2500 });
  assert.equal(observed.selectedRun.runId, activeRunId);
  assert.equal(observed.selectedRun.status, 'running');
  assert.equal(observed.selectedRun.externalReadOnly, true);
  assert.deepEqual(observed.settingsSummary, settingsSummary);
  assert.equal((await payload(sibling, 'app_kill_run', { run_id: activeRunId })).killed, false);
  const done = rpc(sibling, 'codex_wait', { run_id: activeRunId, wait_timeout_ms: 7000 });
  assert.equal((await payload(first, 'codex_kill', { run_id: activeRunId })).killed, true);
  const terminal = await done;
  assert.equal(terminal.result.structuredContent.run.status, 'killed');
  assert.equal(terminal.result.structuredContent.timedOutWaiting, false);
  assert.match(terminal.result.content[0].text, /effort capped/);
  assert.match(terminal.result.content[0].text, /speed=priority.*speed capped/);
  const speedOnly = await payload(sibling, 'app_update_settings', { service_tier: 'standard' });
  assert.deepEqual(speedOnly.settings, { ...settings.settings, serviceTier: 'default', updatedAt: speedOnly.settings.updatedAt });
  assert.equal(speedOnly.effectivePreview.serviceTier, 'default');
  assert.deepEqual(await payload(first, 'app_get_settings'), speedOnly);
});

test('RPC exposes incompatible caps in preview and rejects dispatch before creating a run', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-capability-'));
  const codexHome = path.join(dir, 'isolated-codex-home');
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify([
    { slug: 'high-only', supported_reasoning_levels: [{ effort: 'high' }] },
  ]), { flag: 'wx' });
  const client = startMcpClient(dir, createFakeCodexFixture(dir));
  t.after(() => client.close());
  const tool = (name, args = {}) => client.rpc('tools/call', { name, arguments: args });
  const saved = await tool('app_update_settings', { model: 'high-only', reasoning_effort: 'low', policy_mode: 'cap' });
  assert.match(saved.result.structuredContent.effectivePreview.error, /high-only.*low/);
  assert.deepEqual((await tool('app_get_settings')).result.structuredContent, saved.result.structuredContent);
  assert.equal((await tool('codex_start', { prompt: 'test' })).error.code, -32602);
  assert.deepEqual((await tool('codex_status')).result.structuredContent.runs, []);
  const updated = await tool('app_update_settings', { reasoning_effort: 'high' });
  assert.equal(updated.result.structuredContent.effectivePreview.reasoningEffort, 'high');
  assert.equal(updated.result.structuredContent.effectivePreview.error, undefined);
});

test('stdio monitor discovers an independently written rollout and refuses external kill', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-external-'));
  const now = new Date();
  const day = path.join(dir, 'isolated-codex-home', 'sessions', String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, 'rollout-independent.jsonl');
  const client = startMcpClient(dir, createFakeCodexFixture(dir));
  t.after(() => client.close());
  const tool = async (name, args = {}) => (await client.rpc('tools/call', { name, arguments: args })).result;
  const record = (type, payload) => JSON.stringify({ timestamp: now.toISOString(), type, payload }) + '\n';
  assert.equal((await tool('app_get_state')).structuredContent.runs.length, 0);
  const opened = tool('app_get_state', { wait_ms: 2500 });
  fs.writeFileSync(file, record('session_meta', { id: 'independent', cwd: dir, source: 'exec' })
    + record('event_msg', { type: 'task_started', turn_attribution: { turn_trigger: 'exec' } }), { flag: 'wx' });
  const { selectedRun } = (await opened).structuredContent;
  assert.equal(selectedRun.source, 'external');
  const stopped = await tool('codex_kill', { run_id: selectedRun.runId });
  assert.match(stopped.content[0].text, /managed outside/);
  assert.equal(stopped.structuredContent.killed, false);
  assert.equal(stopped.structuredContent.externalReadOnly, true);
  const terminal = tool('codex_wait', { run_id: selectedRun.runId, wait_timeout_ms: 5000 });
  fs.appendFileSync(file, record('event_msg', { type: 'task_complete' }));
  assert.equal((await terminal).structuredContent.run.status, 'completed');
});

test('large histories keep monitor-opening results below the byte limit and retain full run data for the app', async () => {
  const store = new RunStore();
  const text = '测'.repeat(60_000);
  const run = store.createRun({ title: text, prompt: text, resumedFromThreadId: text });
  for (let i = 0; i < 4; i++) store.addEvent(run.runId, { kind: 'command', data: { output: text } });
  store.finishRun(run.runId, { status: 'completed', finalOutput: text });
  const monitor = await call(store, 'codex_start', {});
  assert.ok(Buffer.byteLength(JSON.stringify(monitor.structuredContent)) < 256 * 1024);
  const page = await call(store, 'app_get_state', { selected_run_id: run.runId });
  assert.equal(page.structuredContent.selectedRun.finalOutput, text);
  assert.equal(page.structuredContent.selectedRun.resumedFromThreadId, text);
});

test('app_get_state checks cursors, selection and known metadata before subscribing', async () => {
  const store = new RunStore();
  const one = store.createRun({ title: 'one' });
  const state = async args => (await call(store, 'app_get_state', args)).structuredContent;
  const now = { selected_run_id: one.runId, after_seq: one.eventCount, wait_ms: 2500 };
  const noWait = { ...now, wait_ms: 0 };
  const immediate = await state({ ...now, after_seq: 0 });
  assert.equal(immediate.events[0].kind, 'run_started');
  assert.equal(immediate.hostSupportsAuxPane, false);
  assert.deepEqual((await state({ ...now, known_run_count: 0 })).events, []);
  assert.equal((await state({ ...now, known_status: 'completed' })).selectedRun.status, 'running');
  assert.deepEqual((await state({ ...noWait, wait_ms: -1 })).events, []);
  assert.equal((await state({ ...now, selected_run_id: 'evicted' })).nextSeq, 1);
  const recovered = await state({ ...now, after_seq: 17 });
  assert.equal(recovered.resetCursor, true);
  assert.deepEqual(recovered.events.map(e => e.seq), [1]);
  await assert.rejects(state({ ...noWait, wait_ms: 0.5 }), /Invalid argument/);
  await assert.rejects(call(store, 'codex_start', { prompt: 'x', resume_thread_id: '--help' }), /Invalid argument/);

  const waiting = state(now);
  store.addEvent(one.runId, { kind: 'command', itemId: 'cmd', status: 'in_progress', data: {} });
  assert.equal((await waiting).events[0].itemId, 'cmd');
  const followNewest = state({ after_seq: 2, wait_ms: 2000 });
  const two = store.createRun({ title: 'two' });
  const changed = await followNewest;
  assert.equal(changed.selectedRun.runId, two.runId);
  assert.deepEqual(changed.events.map(e => e.seq), [1]);
  const lifecycle = state({ ...now, after_seq: 2 });
  store.finishRun(two.runId, { status: 'failed' });
  const otherStopped = await lifecycle;
  assert.deepEqual(otherStopped.events, []);
  assert.equal(otherStopped.runs.find(r => r.runId === two.runId).status, 'failed');
});

test('large backlogs drain in byte-bounded pages without dropping or repeating a sequence', async () => {
  const store = new RunStore();
  const { runId } = store.createRun({});
  for (let i = 0; i < 20; i++) store.addEvent(runId, { kind: 'command', data: { output: '雪'.repeat(21_000) } });
  const seen = [];
  let cursor = 0;
  do {
    const result = await call(store, 'app_get_state', { selected_run_id: runId, after_seq: cursor, wait_ms: 2000 });
    const page = result.structuredContent;
    assert.ok(page.nextSeq > cursor);
    assert.ok(Buffer.byteLength(JSON.stringify(page.events)) < 400 * 1024);
    cursor = page.nextSeq;
    seen.push(...page.events.map(event => event.seq));
    if (!page.hasMore) break;
  } while (true);
  assert.deepEqual(seen, Array.from({ length: 21 }, (_, i) => i + 1));
});

test('caught-up long poll respects its bounded timeout with an unchanged cursor', async t => {
  const store = new RunStore();
  const { runId } = store.createRun({});
  const wait = t.mock.method(store, 'waitForChange');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const response = call(store, 'app_get_state', { selected_run_id: runId, after_seq: 1, wait_ms: 9000 });
  assert.equal(wait.mock.calls[0].arguments[2], 2500);
  t.mock.timers.tick(2500);
  const { structuredContent } = await response;
  assert.deepEqual(structuredContent.events, []);
  assert.equal(structuredContent.nextSeq, 1);
  assert.equal(structuredContent.selectedRun.status, 'running');
});

test('codex_wait defaults to a nonterminal 120 s checkpoint and caps requests at 150 s', async t => {
  const store = new RunStore();
  const { runId } = store.createRun({});
  const wait = t.mock.method(store, 'waitForRun');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [options, expected] of [[{}, 120_000], [{ wait_timeout_ms: 200_000 }, 150_000]]) {
    const response = call(store, 'codex_wait', { run_id: runId, ...options });
    assert.equal(wait.mock.calls.at(-1).arguments[1], expected);
    let settled = false;
    response.then(() => { settled = true; });
    t.mock.timers.tick(expected - 1);
    await Promise.resolve();
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    const result = await response;
    assert.equal(result.structuredContent.timedOutWaiting, true);
    assert.equal(result.structuredContent.run.status, 'running');
    assert.equal(result.isError, undefined);
  }
});

test('token telemetry handles partial counters, cache misses, zero input and invalid values', () => {
  assert.equal(formatUsage({input_tokens: 43_400, cached_input_tokens: 36_890, output_tokens: 612, reasoning_output_tokens: 1200}),
    '43.4k in (85% cached) · 612 out · 1.2k reasoning');
  assert.equal(formatUsage({input_tokens: 10, cached_input_tokens: 0}), '10 in (0% cached)');
  assert.equal(formatUsage({input_tokens: 0, cached_input_tokens: 4, output_tokens: -1}), '0 in');
  assert.equal(formatUsage({input_tokens: 10, cached_input_tokens: 1000}), '10 in (100% cached)');
  assert.equal(formatUsage({input_tokens: NaN, output_tokens: 0}), '0 out');
  assert.equal(formatUsage(null), '');
});

test('stdio long polls receive each emitted JSONL sample while the child is still running', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stream-'));
  const client = startMcpClient(dir, createFakeCodexFixture(dir));
  try {
    const { latencies, activeSamples } = await measureStream(client, dir);
    assert.equal(latencies.length, 32);
    assert.ok(activeSamples > 0);
    t.diagnostic(`JSONL write → MCP client, n=32: median ${latencies[15].toFixed(2)} ms, p95 ${latencies[30].toFixed(2)} ms, max ${latencies[31].toFixed(2)} ms`);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
