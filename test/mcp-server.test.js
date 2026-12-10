'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFakeCodexFixture, startMcpClient, measureStream } = require('./helpers/stdio.cjs');
const { dispatch } = require('../src/mcp-server');
const { RunStore } = require('../src/run-store');
const { formatUsage } = require('../src/usage');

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
    assert.equal(byName.get('app_get_state').inputSchema.properties.wait_ms.default, 0);
    assert.deepEqual(byName.get('app_compact_thread')._meta.ui.visibility, ['app']);
    assert.equal(byName.get('codex_compact').inputSchema.properties.wait_timeout_ms.default, 120000);
    assert.match(byName.get('codex_compact').description, /CONTEXT_CRITICAL/);
    assert.ok(byName.get('codex_start').inputSchema.properties.reasoning_effort.enum.includes('ultra'));
    for (const name of ['codex_start', 'app_update_settings']) {
      assert.deepEqual(byName.get(name).inputSchema.properties.service_tier.enum,
        ['auto', 'default', 'standard', 'priority', 'fast', 'ultrafast']);
    }
    assert.ok(byName.get('codex_start').inputSchema.properties.resume_thread_id);
    assert.equal(byName.get('codex_start').inputSchema.properties.conversation_id.type, 'string');
    assert.equal(byName.get('codex_start').inputSchema.properties.conversation_title.type, 'string');
    assert.deepEqual(byName.get('app_kill_run')._meta.ui.visibility, ['app']);
    assert.deepEqual(byName.get('app_clear_finished')._meta.ui.visibility, ['app']);
    for (const name of ['app_get_settings', 'app_update_settings']) {
      assert.deepEqual(byName.get(name)._meta.ui.visibility, ['app']);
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

test('wait, status and resumed start surface exact warning/critical pressure before the watcher polls', async t => {
  const { store, dir, home } = compactFixture(t);
  const threadId = 'thr-test-001';
  const { runId } = store.createRun({ model: 'gpt-6.2-astra', cwd: dir });
  store.addEvent(runId, { kind: 'thread_started', data: { threadId } });
  store.finishRun(runId, { status: 'completed' });
  const date = new Date();
  const day = path.join(home, 'sessions', String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'));
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, 'rollout-test-' + threadId + '.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: threadId } }) + '\n', { flag: 'wx' });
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
  assert.match(start.result.content[0].text, /Policy applied.*capped/);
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
