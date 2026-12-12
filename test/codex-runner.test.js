'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readLocalCodexConfig, startCodexRun, startCodexCompact, killRun, resolveCodexBinary, terminateChild,
  resolveExecutionConfig } = require('../src/codex-runner');
const { RunStore } = require('../src/run-store');
const { createFakeCodexFixture } = require('./helpers/stdio.cjs');

function compactFixture(t, options = {}, threadId = 'thr-compact-test') {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-compact-test-'));
  const codexHome = path.join(cwd, 'codex-home');
  const day = new Date();
  const dir = path.join('sessions', String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'),
    String(day.getDate()).padStart(2, '0'));
  const rollout = path.join(dir, 'rollout-fixture-' + threadId + '.jsonl');
  fs.mkdirSync(path.join(codexHome, dir), { recursive: true });
  fs.writeFileSync(path.join(codexHome, rollout), JSON.stringify({
    timestamp: new Date(Date.now() - 2000).toISOString(), type: 'event_msg',
    payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 229000 }, model_context_window: 258400 } },
  }) + '\n');
  fs.writeFileSync(path.join(cwd, 'mock-app-server.json'), JSON.stringify({ ...options,
    ...(options.rollout && { rollout }) }));
  const runStore = new RunStore({ dataDir: path.join(cwd, 'store') });
  t.after(() => {
    for (const run of runStore.listRuns()) if (run.status === 'running') killRun(run.runId);
    runStore.close();
  });
  return { cwd, codexHome, runStore, threadId, codexBinOverride: path.join(__dirname, 'helpers', 'compact-app-server.cjs') };
}

test('policy provenance includes only applied plugin fields and preserves requests and capability limits', () => {
  const settings = { model: 'plugin', reasoningEffort: 'ultra', serviceTier: 'ultrafast', policyMode: 'default' };
  const fieldScopes = { model: 'workspace', reasoningEffort: 'conversation', serviceTier: 'global', policyMode: 'global' };
  const availableModels = [{ slug: 'plugin', efforts: ['high'], serviceTiers: ['default'] }];
  const inputs = { settings, fieldScopes, availableModels, env: {} };
  const requested = { requestedModel: 'custom', requestedEffort: 'low', requestedServiceTier: 'priority' };
  assert.deepEqual(resolveExecutionConfig({ ...inputs, ...requested }).configSource, {
    modelSource: 'explicit', effortSource: 'explicit', serviceTierSource: 'explicit', ...requested,
  });
  assert.deepEqual(resolveExecutionConfig({ ...inputs, requestedEffort: 'high' }).configSource, {
    modelSource: 'plugin_default', effortSource: 'explicit', serviceTierSource: 'plugin_default',
    modelScope: 'workspace', serviceTierScope: 'global', settingsScope: 'workspace',
    requestedEffort: 'high', serviceTierClampedFrom: 'ultrafast',
  });
  assert.deepEqual(resolveExecutionConfig({ ...inputs, ...requested, settings: { ...settings, policyMode: 'enforce' } }).configSource, {
    modelSource: 'plugin_enforce', effortSource: 'plugin_enforce', serviceTierSource: 'plugin_enforce',
    modelScope: 'workspace', effortScope: 'conversation', serviceTierScope: 'global', settingsScope: 'conversation',
    ...requested, capabilityClampedFrom: 'ultra', serviceTierClampedFrom: 'ultrafast',
  });
});

test('native compaction applies the scoped policy to the persistent profile before thread/resume', async t => {
  const opts = compactFixture(t, { model: 'replacement', serviceTier: 'default' });
  const { runStore, threadId } = opts;
  const previous = runStore.createRun({ threadId, model: 'old', reasoningEffort: 'ultra', serviceTier: 'priority', cwd: opts.cwd });
  runStore.finishRun(previous.runId, { status: 'completed' });
  let writes;
  const started = startCodexCompact({
    ...opts,
    settings: { model: 'replacement', reasoningEffort: 'high', serviceTier: 'default', policyMode: 'cap' },
    fieldScopes: { model: 'global', reasoningEffort: 'workspace', serviceTier: 'global', policyMode: 'conversation' },
    spawnImpl(...args) {
      const child = require('node:child_process').spawn(...args);
      writes = t.mock.method(child.stdin, 'write');
      return child;
    },
  });
  const { run } = await runStore.waitForRun(started.runId);
  assert.equal(run.status, 'completed', run.stderr || run.error);
  const resume = writes.mock.calls.map(call => JSON.parse(call.arguments[0])).find(msg => msg.method === 'thread/resume');
  assert.deepEqual(resume.params.config, { model_reasoning_effort: 'high' });
  assert.deepEqual(run.configSource, {
    modelSource: 'plugin_enforce', effortSource: 'plugin_cap', serviceTierSource: 'plugin_cap',
    requestedModel: 'old', requestedEffort: 'ultra', requestedServiceTier: 'priority',
    modelScope: 'global', effortScope: 'workspace', serviceTierScope: 'global', settingsScope: 'conversation',
  });
});

test('native compaction inherits the target thread profile and uses stdio telemetry when its rollout is stale', async t => {
  const opts = compactFixture(t, { model: 'fixture-model', serviceTier: 'priority' });
  const { runStore, threadId } = opts;
  const previous = runStore.createRun({ model: 'fixture-model', reasoningEffort: 'high', serviceTier: 'priority', cwd: opts.cwd });
  runStore.addEvent(previous.runId, { kind: 'thread_started', data: { threadId } });
  runStore.finishRun(previous.runId, { status: 'completed' });
  const started = startCodexCompact({ ...opts, trigger: 'gemini', conversationId: 'group', conversationTitle: 'Project' });
  assert.equal(started.mode, 'compact');
  assert.equal(started.threadId, threadId);
  assert.equal(started.resumedFromThreadId, threadId);
  assert.equal(started.context.usedTokens, 229000);
  assert.equal(started.title, 'Gemini 触发上下文压缩');
  assert.equal(started.sandbox, 'read-only');
  assert.equal(started.conversationId, 'group');
  assert.equal(started.reasoningEffort, 'high');
  const { run } = await runStore.waitForRun(started.runId);
  assert.equal(run.status, 'completed', run.stderr || run.error);
  assert.equal(run.exitCode, 0);
  assert.equal(run.context.source, 'app_server');
  assert.equal(run.context.beforeCompactTokens, 229000);
  assert.equal(run.context.afterCompactTokens, 36700);
  assert.equal(run.context.compactionCount, 1);
  assert.ok(run.context.lastCompactedAt >= run.startedAt);
  assert.equal(run.context.usedPercent, 14.2);
  assert.match(run.finalOutput, /229,000 \(88.6%\) → 36,700 \(14.2%\)/);
  assert.ok(run.finalOutput.includes(threadId));
  const events = runStore.getEvents(run.runId).events.filter(event => event.kind === 'context_compaction');
  assert.deepEqual(events.map(e => [e.itemId, e.status]), [[undefined, 'in_progress'], ['compact-item', 'in_progress'],
    ['compact-item', 'completed'], ['compact-item', 'completed']]);
  assert.deepEqual(events.at(-1).data, { beforeTokens: 229000, beforePercent: 88.6, afterTokens: 36700,
    afterPercent: 14.2, windowTokens: 258400, savedTokens: 192300 });

  // The rollout still contains the sample taken before the first compaction.
  const next = startCodexCompact(opts);
  assert.equal(next.context.usedTokens, 36700);
  const second = (await runStore.waitForRun(next.runId)).run;
  assert.equal(second.context.compactionCount, 2);
  assert.equal(second.context.beforeCompactTokens, 36700);
});

test('compaction prefers a new rollout token sample and omits unavailable post-compaction counts', async t => {
  for (const rollout of [true, false]) {
    const opts = compactFixture(t, rollout ? { rollout } : { noUsage: true });
    const started = startCodexCompact(opts);
    const { run } = await opts.runStore.waitForRun(started.runId);
    assert.equal(run.status, 'completed', run.error);
    if (rollout) {
      assert.equal(run.context.source, 'rollout');
      assert.equal(run.context.afterCompactTokens, 35000);
      assert.equal(run.context.compactionCount, 1);
    } else {
      assert.equal(run.context, null);
      assert.match(run.finalOutput, /^Context compacted\. Continue/);
      const next = startCodexCompact(opts);
      assert.equal(next.context, null);
      await opts.runStore.waitForRun(next.runId);
    }
  }
});

test('compact validates thread IDs, rejects simultaneous writers across stores and can be cancelled', async t => {
  const opts = compactFixture(t, { hang: true });
  for (const threadId of ['', ' --last', 'id\n', null]) {
    assert.throws(() => startCodexCompact({ ...opts, threadId }), new TypeError('Invalid thread_id'));
  }
  const peer = new RunStore({ dataDir: opts.runStore.dataDir });
  t.after(() => peer.close());
  const started = startCodexCompact(opts);
  assert.equal(started.status, 'running');
  assert.throws(() => startCodexCompact({ ...opts, runStore: peer }), { code: 'THREAD_BUSY' });
  assert.throws(() => startCodexRun({ ...opts, runStore: peer, prompt: 'follow up', resumeThreadId: opts.threadId }),
    { code: 'THREAD_BUSY' });
  assert.equal(killRun(started.runId), true);
  assert.equal((await opts.runStore.waitForRun(started.runId)).run.status, 'killed');
  assert.equal(killRun(started.runId), false);
});

test('native compaction propagates handshake, start, notification and terminal-turn failures', async t => {
  for (const [options, expected] of [[{ failId: 1 }, 'Rejected initialize'], [{ failId: 2 }, 'Rejected thread/resume'],
    [{ failId: 3 }, 'Rejected thread/compact/start'], [{ notifyError: true }, 'Native compaction error'],
    [{ status: 'failed' }, 'Turn ended'], [{ status: 'interrupted' }, 'Turn ended']]) {
    const opts = compactFixture(t, options);
    const started = startCodexCompact(opts);
    const { run } = await opts.runStore.waitForRun(started.runId);
    assert.equal(run.status, 'failed');
    assert.equal(run.error, expected, run.stderr);
    assert.equal(killRun(started.runId), false);
    assert.equal(run.context.compactionCount, 0);
  }
});

test('compact targets persistent history when an ephemeral turn reports the same thread ID', async t => {
  const opts = compactFixture(t, { model: 'durable-model' });
  const { runStore, threadId } = opts;
  function record(model, ephemeral) {
    const { runId } = runStore.createRun({ model, ephemeral, cwd: opts.cwd });
    runStore.addEvent(runId, { kind: 'thread_started', data: { threadId } });
    runStore.finishRun(runId, { status: 'completed' });
  }
  record('temporary-model', true);
  assert.throws(() => startCodexCompact(opts), /no persistent thread/);
  record('durable-model', false);
  record('temporary-model', true);
  const compact = startCodexCompact(opts);
  assert.equal(compact.model, 'durable-model');
  assert.equal((await runStore.waitForRun(compact.runId)).run.status, 'completed');
});

test('compact deadlines clamp to five seconds through ten minutes and terminate the tracked run', t => {
  const opts = compactFixture(t, { hang: true });
  const setTimer = global.setTimeout;
  for (const [timeoutMs, expected] of [[0, 5000], [900000, 600000], [NaN, 180000]]) {
    let expire;
    const timer = t.mock.method(global, 'setTimeout', (callback, delay, ...args) => {
      if (delay === expected) expire = callback;
      return setTimer(callback, delay, ...args);
    });
    const run = startCodexCompact({ ...opts, timeoutMs });
    timer.mock.restore();
    assert.equal(typeof expire, 'function');
    expire();
    assert.equal(opts.runStore.getRun(run.runId).status, 'timed_out');
    assert.equal(killRun(run.runId), false);
  }
});

test('exec refreshes the exact thread rollout before settling waiters, except for ephemeral turns', async t => {
  const opts = compactFixture(t, {}, 'thr-test-001');
  const codexBinOverride = createFakeCodexFixture(opts.cwd);
  for (const ephemeral of [false, true]) {
    const started = startCodexRun({ ...opts, codexBinOverride, prompt: 'sample', ephemeral });
    const { run } = await opts.runStore.waitForRun(started.runId);
    assert.equal(run.status, 'completed', run.error);
    assert.equal(run.context.source, ephemeral ? 'estimate' : 'rollout');
    assert.equal(run.context.usedTokens, ephemeral ? 1242 : 229000);
  }
});

test('reads current top-level Codex defaults, quoted keys, comments and escaped strings', t => {
  const settings = [
    '\uFEFF# model = "comment"',
    '"model" = "fixture#\\U00000041" # keep the hash in the string',
    "model_reasoning_effort = 'extra_high'",
    '# service_tier = "ultrafast"',
    'service_tier = "priority" # active root setting',
    'instructions = """',
    'model = "inside a multiline string"',
    'service_tier = "default"',
    '[not_a_table]',
    '"""',
    '[profiles.alternate]',
    'model = "nested"',
    'model_reasoning_effort = "low"',
    'service_tier = "ultrafast"',
  ].join('\r\n');
  const read = t.mock.method(fs, 'readFileSync', () => settings);
  assert.deepEqual(readLocalCodexConfig(), { model: 'fixture#A', reasoningEffort: 'xhigh', serviceTier: 'priority' });
  const expectedDir = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  assert.deepEqual(read.mock.calls[0].arguments, [path.join(expectedDir, 'config.toml'), 'utf8']);
  const homeDir = path.resolve('isolated-cli');
  read.mock.mockImplementation(() => "model = 'second-read'");
  assert.deepEqual(readLocalCodexConfig(homeDir), { model: 'second-read' });
  assert.deepEqual(read.mock.calls[1].arguments, [path.join(homeDir, 'config.toml'), 'utf8']);
});

test('reads canonical or aliased root service tiers and ignores unsupported or malformed values', t => {
  const read = t.mock.method(fs, 'readFileSync');
  for (const [value, expected] of [
    ["'standard'", 'default'], ['"fast"', 'priority'], ['"ultra\\u0066ast"', 'ultrafast'],
    ["'default'", 'default'], ["'auto'"], ['"future"'], ['"priority" trailing'], ['unquoted'],
    ['"fast#priority"'], ['"fast\\z"'],
  ]) {
    read.mock.mockImplementation(() => `"service_tier" = ${value}\n# service_tier = "ultrafast"`);
    assert.deepEqual(readLocalCodexConfig(), expected ? { serviceTier: expected } : {});
  }
});

test('nested, multiline, malformed and missing settings do not become CLI defaults', t => {
  const read = t.mock.method(fs, 'readFileSync', () => [
    'model = "invalid\\z"',
    'model_reasoning_effort = unknown',
    'model = "unclosed',
    "notes = '''", "model = 'inside literal text'", "'''",
    'model = "has\\u0000control"',
    'model = "trailing" junk',
    'model_reasoning_effort = "unknown"',
    'metadata = {', 'model = "nested"', '}',
    '[[providers]]', 'model = "inside array table"',
  ].join('\n'));
  assert.deepEqual(readLocalCodexConfig(), {});
  read.mock.mockImplementation(() => 'model = bad\nmodel_reasoning_effort = "ultra"');
  assert.deepEqual(readLocalCodexConfig(), { reasoningEffort: 'ultra' });
  for (const code of ['ENOENT', 'EACCES']) {
    read.mock.mockImplementation(() => { throw Object.assign(new Error('unavailable'), { code }); });
    assert.deepEqual(readLocalCodexConfig(), {});
  }
});

test('invalid resume arguments fail before creating a run or launching a process', () => {
  for (const resumeThreadId of ['', '   ', '-x', ' --last ', 'old\nthread', 'id\x00', 'id\x7f', 42, null]) {
    assert.throws(() => startCodexRun({ resumeThreadId }), /Invalid resume_thread_id/);
  }
});

test('macOS and Linux discovery searches every candidate in platform order before PATH', t => {
  // All filesystem probes in this test are mocked. Use POSIX spelling so the
  // expected paths are identical on Windows, macOS and Linux.
  const home = '/fixtures/codex-home';
  let available;
  const checked = [];
  t.mock.method(fs, 'statSync', file => {
    checked.push(file);
    return available.has(file) ? { isFile: () => true } : undefined;
  });
  t.mock.method(fs, 'accessSync', () => {});
  const local = home + '/.local/bin/codex';
  const override = home + '/override';
  for (const [platform, paths] of Object.entries({
    darwin: ['/Applications/Codex.app/Contents/Resources/codex',
      home + '/Applications/Codex.app/Contents/Resources/codex',
      '/opt/homebrew/bin/codex', '/usr/local/bin/codex', local],
    linux: ['/usr/lib/chatgpt/resources/codex', '/usr/local/bin/codex', '/usr/bin/codex',
      local, home + '/.npm-global/bin/codex'],
  })) {
    const candidates = [override, ...paths];
    available = new Set(candidates);
    for (let i = 0; i <= candidates.length; i++) {
      checked.length = 0;
      assert.equal(resolveCodexBinary(platform, { CODEX_CLI_PATH: override }, home), candidates[i] || 'codex');
      assert.deepEqual(checked, candidates.slice(0, i + 1));
      available.delete(candidates[i]);
    }
  }
});

test('POSIX termination signals the owned process group, escalates after 1500 ms and handles lost groups', t => {
  const signals = [];
  const kill = t.mock.method(process, 'kill', (pid, signal) => signals.push([pid, signal]));
  let escalated;
  let unrefed = false;
  t.mock.method(global, 'setTimeout', (callback, delay) => {
    assert.equal(delay, 1500);
    escalated = callback;
    return { unref() { unrefed = true; } };
  });
  const child = { pid: 43210, kill: t.mock.fn() };
  for (const platform of ['darwin', 'linux']) {
    child.exitCode = platform === 'darwin' ? 0 : null;
    signals.length = 0;
    terminateChild(child, platform);
    assert.deepEqual(signals, [[-child.pid, 'SIGTERM']]);
    assert.equal(unrefed, true);
    escalated();
    assert.deepEqual(signals.at(-1), [-child.pid, 'SIGKILL']);
  }
  for (const code of ['ESRCH', 'EPERM']) {
    kill.mock.mockImplementation(() => { throw Object.assign(new Error(code), { code }); });
    terminateChild(child, 'linux');
  }
  assert.deepEqual(child.kill.mock.calls.map(call => call.arguments), [['SIGTERM'], ['SIGTERM']]);
});

if (process.platform !== 'win32') {
  test('native POSIX group cleanup reaches a TERM-resistant grandchild after the leader exits', { timeout: 8000 }, async t => {
    const { spawn } = require('node:child_process');
    const { once } = require('node:events');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-group-fixture-'));
    const grandchild = "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000);";
    const leader = "require('node:child_process').spawn(process.execPath, ['-e', process.argv[1]], " +
      "{ stdio: ['ignore', 'inherit', 'inherit'] });";
    const child = spawn(process.execPath, ['-e', leader, grandchild], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let closed = false;
    t.after(() => {
      if (!closed && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already gone. */ }
      }
    });
    const close = once(child, 'close');
    await once(child.stdout, 'data');
    const start = Date.now();
    terminateChild(child);
    // The grandchild inherits the stdout pipe; close waits until both release it.
    const [, signal] = await close;
    closed = true;
    assert.equal(signal, 'SIGTERM');
    assert.ok(Date.now() - start >= 1400);
  });
}
