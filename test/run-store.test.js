'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { RunStore, HOT_RUN_CACHE_SIZE } = require('../src/run-store');
const { computeContextTelemetry } = require('../src/usage');
const { clampReasoningEffort, resolveCodexBinary, startCodexRun, killRun } = require('../src/codex-runner');

const runOptions = {
  title: 'Fixture run', mode: 'exec', model: 'gpt-6.2-sol', reasoningEffort: 'medium',
  sandbox: 'workspace-write', cwd: process.cwd(), prompt: 'Fixture prompt',
};

function log(text) {
  return { kind: 'system_log', data: { level: 'info', text } };
}

test('steering belongs to the live owner, while bounded guidance survives peer reads and restart', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-steer-'));
  const store = new RunStore({ dataDir });
  const { runId, trigger, steeredMessages } = store.createRun(runOptions);
  assert.equal(trigger, 'gemini');
  assert.deepEqual(steeredMessages, []);
  store.setRunSteerable(runId, true);
  store.recordSteer(runId, 'a'.repeat(2100));
  const peer = new RunStore({ dataDir });
  t.after(() => { peer.close(); store.close(); });
  const [summary] = store.listRuns();
  assert.equal(summary.canSteer, true);
  assert.equal(summary.activityPreview, '收到用户实时指令');
  assert.equal(peer.getRun(runId).canSteer, false);
  assert.equal(peer.getRun(runId).externalReadOnly, true);
  assert.deepEqual(peer.getRun(runId).steeredMessages, summary.steeredMessages);
  assert.equal(summary.steeredMessages[0].text.length, 2000);
  summary.steeredMessages[0].text = 'mutated';
  assert.match(store.getRun(runId).steeredMessages[0].text, /^a+/);
  peer.recordSteer(runId, 'ignored');
  const done = store.finishRun(runId, { status: 'completed' });
  assert.equal(done.canSteer, false);
  const restored = new RunStore({ dataDir });
  t.after(() => restored.close());
  assert.deepEqual(restored.getRun(runId), done);
  assert.equal(restored.getEvents(runId).events[1].data.text.length, 2100);
});

test('per-thread queues are bounded, copy on read, and migrate when a fresh run gets its thread ID', () => {
  const store = new RunStore();
  const { runId } = store.createRun(runOptions);
  const key = 'run:' + runId;
  const first = store.enqueueMessage(key, { runId, prompt: 'first' });
  first.prompt = 'mutated';
  store.addEvent(runId, { kind: 'thread_started', data: { threadId: 'real' } });
  assert.deepEqual(store.listQueued(key), []);
  const [migrated] = store.listQueued('real');
  assert.equal(migrated.id, first.id);
  assert.equal(migrated.queueKey, 'real');
  migrated.prompt = 'changed';
  for (let i = 1; i < 10; i++) store.enqueueMessage('real', { prompt: String(i) });
  assert.throws(() => store.enqueueMessage('real', { prompt: 'extra' }), { code: 'QUEUE_FULL' });
  const other = store.enqueueMessage('other', { prompt: 'independent' });
  assert.equal(store.shiftQueued('real').prompt, 'first');
  assert.equal(store.cancelQueued(first.id), false);
  assert.equal(store.cancelQueued(other.id), true);
  assert.deepEqual(store.listQueued('other'), []);
  assert.equal(store.listQueued('real').length, 9);
});

test('reusable threads respect workspace, conversation, exclusions and the most recent persistent turn', () => {
  const store = new RunStore();
  const options = { ...runOptions, cwd: 'E:\\Work\\Repo', conversationId: 'review' };
  const find = overrides => store.findReusableThread({ cwd: 'e:/work/./repo/', conversationId: ' review ', ...overrides });
  store.upsertExternal({ ...options, runId: 'ext-cli', threadId: 'cli', startedAt: 1, finishedAt: 2,
    status: 'completed', filesChanged: [], eventCount: 0 }, []);
  const finish = (args, status = 'completed') => {
    const { runId } = store.createRun({ ...options, threadId: 'bridge', ...args });
    store.finishRun(runId, { status });
    return runId;
  };
  const runId = finish({});
  finish({ threadId: 'temporary', ephemeral: true });
  finish({ threadId: 'other', cwd: 'e:/other/repo' });
  finish({ threadId: 'unrelated', conversationId: 'different' });
  assert.deepEqual(find(), { threadId: 'bridge', runId, title: options.title, usedPercent: null, status: 'normal' });
  assert.equal(find({ cwd: '' }), null);
  assert.equal(find({ conversationId: ' ' }), null);
  assert.equal(find({ excludeRunId: runId }).threadId, 'cli');
  assert.equal(find({ excludeThreadId: 'bridge' }).threadId, 'cli');
  finish({}, 'failed');
  assert.equal(find().threadId, 'cli');
  store.createRun({ ...options, resumedFromThreadId: 'cli' });
  assert.equal(find(), null);
});

test('context updates are isolated, persisted and only notify for meaningful changes', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-context-store-'));
  const store = new RunStore({ dataDir, availableModels: [{ slug: 'test', contextWindow: 1000, effectiveContextWindow: 950 }] });
  t.after(() => store.close());
  const first = store.createRun({ ...runOptions, model: 'test', threadId: 'same' });
  store.addEvent(first.runId, { kind: 'turn_completed', data: { usage: { input_tokens: 600, output_tokens: 90 } } });
  const estimate = store.getRun(first.runId).context;
  assert.deepEqual([estimate.usedTokens, estimate.windowTokens, estimate.status, estimate.source], [690, 950, 'warn', 'estimate']);
  store.finishRun(first.runId, { status: 'completed' });
  const next = store.createRun({ ...runOptions, mode: 'compact', resumedFromThreadId: 'same' });
  assert.ok(store.hasActiveRunForThread('same', 'compact'));
  assert.ok(!store.hasActiveRunForThread('other'));
  assert.equal(store.findLatestRunByThread('same').runId, next.runId);
  store.addEvent(next.runId, { kind: 'thread_started', data: { threadId: 'same' } });
  const context = computeContextTelemetry({ usedTokens: 100, windowTokens: 1000, source: 'app_server',
    compactionCount: 2, lastCompactedAt: 500, beforeCompactTokens: 880, afterCompactTokens: 100, updatedAt: 500 });
  const changes = t.mock.method(store, 'notifyChange');
  store.updateRunContext(next.runId, context);
  store.updateThreadContext('same', { ...context, updatedAt: 501 });
  store.updateThreadContext('same', { ...context, source: 'rollout', usedTokens: 880, updatedAt: 100 });
  assert.deepEqual(changes.mock.calls.map(c => c.arguments), [[next.runId]]);
  store.addEvent(next.runId, { kind: 'turn_completed', data: { usage: { input_tokens: 830, output_tokens: 900 } } });
  assert.equal(store.getRun(next.runId).context.usedTokens, 100);
  const rollout = computeContextTelemetry({ usedTokens: 120, windowTokens: 1000, updatedAt: 510 });
  store.updateThreadContext('same', rollout);
  const current = store.getRun(next.runId).context;
  assert.deepEqual([current.usedTokens, current.beforeCompactTokens, current.afterCompactTokens,
    current.lastCompactedAt, current.compactionCount], [120, 880, 100, 500, 2]);
  store.finishRun(next.runId, { status: 'completed' });
  assert.ok(!store.hasActiveRunForThread('same'));
  assert.deepEqual(store.getRun(first.runId).context, estimate);
  store.listRuns()[0].context.usedTokens = 999;
  assert.equal(store.getRun(next.runId).context.usedTokens, 120);
  const peer = new RunStore({ dataDir });
  t.after(() => peer.close());
  assert.deepEqual(peer.getRun(next.runId).context, current);
  assert.deepEqual(peer.listRuns().find(r => r.runId === first.runId).context, estimate);
  const temporary = store.createRun({ ...runOptions, threadId: 'same', ephemeral: true });
  assert.equal(store.findLatestRunByThread('same').runId, temporary.runId);
  assert.equal(store.findLatestRunByThread('same', { persistentOnly: true }).runId, next.runId);
  store.updateThreadContext('same', { ...rollout, usedTokens: 150, updatedAt: 530 });
  assert.equal(store.getRun(temporary.runId).context, null);
  assert.equal(store.getRun(next.runId).context.usedTokens, 150);
});

function fakeRunner(options = {}) {
  const runStore = new RunStore();
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let prompt = '';
  child.stdin.setEncoding('utf8').on('data', text => { prompt += text; });
  child.kills = 0;
  child.kill = () => {
    child.kills++;
    child.emit('close', null, 'SIGTERM');
    return true;
  };
  let invocation;
  const run = startCodexRun({
    runStore,
    prompt: 'hello, 世界\nsecond line',
    codexBinOverride: 'fixture-codex', transport: 'exec',
    spawnImpl(binary, args, spawnOptions) {
      invocation = { binary, args, spawnOptions, outFile: args[args.indexOf('-o') + 1] };
      return child;
    },
    ...options,
  });
  return { runStore, child, run, invocation, get prompt() { return prompt; } };
}

test('change subscriptions settle in the same turn on matching events or run list transitions', async () => {
  const store = new RunStore();
  const empty = store.waitForChange(null, 0, 2_500);
  const first = store.createRun(runOptions);
  await empty;
  const second = store.createRun(runOptions);
  const seen = [];
  const watch = (run, label) => store.waitForChange(run.runId, store.getRun(run.runId).eventCount, 2500)
    .then(() => seen.push(label));
  watch(first, 'selected');
  watch(first, 'same run in a second pane');
  watch(second, 'other pane');
  store.addEvent(first.runId, log('one line'));
  await Promise.resolve(); // No polling interval, task or timer needs to run.
  assert.deepEqual(seen, ['selected', 'same run in a second pane']);
  watch(first, 'before new run');
  const third = store.createRun(runOptions);
  await Promise.resolve();
  assert.deepEqual(seen.slice(2).sort(), ['before new run', 'other pane']);
  watch(first, 'other run completed');
  store.finishRun(third.runId, { status: 'completed' });
  await Promise.resolve();
  assert.equal(seen.at(-1), 'other run completed');
  watch(first, 'cleared');
  store.clearFinishedRuns();
  await Promise.resolve();
  assert.equal(seen.at(-1), 'cleared');
});

test('change subscriptions release unrefed timers and listeners after notification and timeout', async t => {
  const store = new RunStore();
  const { runId } = store.createRun(runOptions);
  const timers = [];
  t.mock.method(global, 'setTimeout', (callback, delay) => {
    const timer = { callback, delay, unref: t.mock.fn() };
    timers.push(timer);
    return timer;
  });
  const cleared = t.mock.method(global, 'clearTimeout', () => {});
  await store.waitForChange(runId, 0, 2_500); // unread run_started
  await store.waitForChange('missing', 0, 2_500);
  await store.waitForChange(runId, 1, -30);
  assert.equal(timers.length, 0);
  const notified = store.waitForChange(runId, 1, 99_999);
  const expires = store.waitForChange(runId, 1, 220);
  assert.deepEqual(timers.map(timer => timer.delay), [2500, 220]);
  assert.ok(timers.every(timer => timer.unref.mock.callCount() === 1));
  timers[1].callback();
  await expires;
  store.addEvent(runId, log('wake'));
  await notified;
  store.addEvent(runId, log('no listeners'));
  store.createRun(runOptions);
  assert.deepEqual(cleared.mock.calls.map(call => call.arguments[0]).filter(Boolean), [timers[1], timers[0]]);
});

test('item clocks survive updates and history eviction, and stay isolated by run and item', t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const store = new RunStore();
  const { runId } = store.createRun(runOptions);
  const other = store.createRun(runOptions);
  const add = (id, kind, itemId, status) => store.addEvent(id, { kind, itemId, status, data: {} });
  const started = add(runId, 'command', 'first', 'in_progress');
  now += 40;
  const tool = add(runId, 'tool_call', 'second', 'in_progress');
  const otherStart = add(other.runId, 'command', 'first', 'in_progress');
  now += 120;
  const updated = add(runId, 'command', 'first', 'in_progress');
  for (let i = 0; i < 2_000; i++) store.addEvent(runId, log('output'));
  now += 81;
  const done = add(runId, 'command', 'first', 'completed');
  const failedTool = add(runId, 'tool_call', 'second', 'failed');
  const otherDone = add(other.runId, 'command', 'first', 'completed');
  const instant = add(runId, 'file_change', 'patch', 'completed');
  assert.deepEqual([started, updated, done].map(event => [event.startedAt, event.durationMs]),
    [[1000, 0], [1000, 160], [1000, 241]]);
  assert.deepEqual([failedTool.startedAt, failedTool.durationMs], [tool.ts, 201]);
  assert.deepEqual([otherDone.startedAt, otherDone.durationMs], [otherStart.ts, 201]);
  assert.deepEqual([instant.startedAt, instant.durationMs], [now, null]);
});

test('snapshot publication retries transient Windows locks and recovers a still-locked final snapshot', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-rename-test-'));
  const rename = fs.renameSync;
  const failures = ['EPERM', 'EBUSY', 'EACCES'];
  let foreverLocked = false;
  let lastTarget;
  const publish = t.mock.method(fs, 'renameSync', (source, target) => {
    lastTarget = target;
    const code = foreverLocked ? 'EBUSY' : failures.shift();
    if (code) throw Object.assign(new Error(code), { code });
    rename(source, target);
  });
  const store = new RunStore({ dataDir });
  const run = store.createRun({ ...runOptions, resumedFromThreadId: 'parent-thread' });
  assert.equal(publish.mock.callCount(), 4);
  assert.equal(JSON.parse(fs.readFileSync(lastTarget)).run.resumedFromThreadId, 'parent-thread');
  const diagnostics = t.mock.method(process.stderr, 'write', () => true);
  foreverLocked = true;
  store.finishRun(run.runId, { status: 'completed', finalOutput: 'saved during lock' });
  assert.equal(publish.mock.callCount(), 8); // Bounded retries even on persistent locks.
  assert.equal(diagnostics.mock.callCount(), 1);
  assert.equal(JSON.parse(fs.readFileSync(lastTarget)).run.status, 'running');
  const recovered = new RunStore({ dataDir });
  assert.equal(recovered.getRun(run.runId).status, 'completed');
  assert.equal(recovered.getRun(run.runId).finalOutput, 'saved during lock');
  assert.equal(recovered.listRuns()[0].resumedFromThreadId, 'parent-thread');
  const unlink = fs.unlinkSync;
  const lock = t.mock.method(fs, 'unlinkSync', file => {
    if (file === lastTarget) throw Object.assign(new Error('locked'), { code: 'EPERM' });
    unlink(file);
  });
  assert.throws(() => recovered.clearFinishedRuns(), { code: 'EPERM' });
  assert.equal(new RunStore({ dataDir }).getRun(run.runId).finalOutput, 'saved during lock');
  lock.mock.restore();
  assert.equal(recovered.clearFinishedRuns(), 1);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'runs')), []);
  assert.deepEqual(new RunStore({ dataDir }).listRuns(), []);
});

test('an old locked snapshot does not interrupt run creation or terminal transitions during pruning', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-prune-test-'));
  const store = new RunStore({ dataDir });
  const locked = store.createRun(runOptions);
  store.finishRun(locked.runId, { status: 'completed' });
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', file => {
    if (path.basename(file) === locked.runId + '.json') {
      throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    }
    unlink(file);
  });
  t.mock.method(process.stderr, 'write', () => true);
  const active = Array.from({ length: 50 }, () => store.createRun(runOptions));
  assert.equal(store.listRuns().length, 51);
  assert.equal(store.finishRun(active[0].runId, { status: 'completed' }).status, 'completed');
  assert.equal(store.listRuns().length, 50);
  assert.equal(store.getRun(active[0].runId), null);
  assert.equal(store.getRun(locked.runId).status, 'completed');
});

test('isolates concurrent runs and supports independent waiters and wait timeouts', async () => {
  const store = new RunStore();
  const first = store.createRun(runOptions);
  const second = store.createRun({ ...runOptions, title: 'Second' });
  assert.notEqual(first.runId, second.runId);
  assert.deepEqual(store.listRuns().map(run => run.runId), [second.runId, first.runId]);
  assert.ok(!Object.hasOwn(store.listRuns()[0], 'prompt'));
  const waitingFirst = store.waitForRun(first.runId, 5_000);
  const alsoWaitingFirst = store.waitForRun(first.runId, 5_000);
  const waitingSecond = store.waitForRun(second.runId, 5_000);
  store.addEvent(first.runId, { kind: 'thread_started', data: { threadId: 'session-one' } });
  store.addEvent(second.runId, log('only second'));
  const timedOut = await store.waitForRun(first.runId, 0);
  assert.equal(timedOut.timedOutWaiting, true);
  assert.equal(timedOut.run.status, 'running');
  assert.equal(timedOut.run.threadId, 'session-one');

  const finishedSecond = store.finishRun(second.runId, { status: 'completed', exitCode: 0, finalOutput: 'Done' });
  assert.deepEqual(await waitingSecond, { timedOutWaiting: false, run: finishedSecond });
  assert.equal(store.getRun(first.runId).status, 'running');
  const finishedFirst = store.finishRun(first.runId, { status: 'failed', error: 'fixture error' });
  for (const waiting of [waitingFirst, alsoWaitingFirst, store.waitForRun(first.runId)]) {
    assert.deepEqual(await waiting, { timedOutWaiting: false, run: finishedFirst });
  }
  assert.equal(store.finishRun(first.runId, { status: 'killed' }), null);
  assert.equal(store.addEvent(first.runId, log('late output')), null);
  assert.deepEqual(await store.waitForRun('absent'), { timedOutWaiting: false, run: null });
  assert.deepEqual(store.getEvents(second.runId).events.map(event => event.kind),
    ['run_started', 'system_log', 'run_finished']);
  assert.deepEqual(store.getEvents(first.runId).events.map(event => event.kind),
    ['run_started', 'thread_started', 'run_finished']);
});

test('thread dialogues isolate essentials, keep all 20 turns, and bound escaped UTF-8 bytes', () => {
  const store = new RunStore();
  const huge = '中文🌐\u0000"\\'.repeat(5000);
  const ids = Array.from({ length: 20 }, (_, i) => {
    const { runId } = store.createRun({ ...runOptions, prompt: 'ask ' + i + huge });
    store.recordSteer(runId, 'guide ' + i);
    store.addEvent(runId, { kind: 'command', data: { command: 'echo private', output: 'private output' } });
    store.addEvent(runId, { kind: 'file_change', data: { changes: [{ path: i ? 'file.js' : huge, kind: 'add' }] } });
    store.finishRun(runId, { status: 'completed', finalOutput: 'reply ' + i + huge, stderr: 'private error' });
    return runId;
  });
  const turns = store.getThreadDialogues([...ids, 'missing']);
  const encoded = JSON.stringify(turns);
  assert.ok(Buffer.byteLength(encoded) <= 220 * 1024);
  assert.doesNotMatch(encoded, /private/);
  assert.deepEqual(turns.map(turn => turn.runId), ids);
  turns.forEach((turn, i) => {
    assert.ok(turn.prompt.startsWith('ask ' + i));
    assert.ok(turn.finalOutput.startsWith('reply ' + i));
    assert.equal(turn.prompt.isWellFormed(), true);
    assert.equal(turn.finalOutput.isWellFormed(), true);
    assert.equal(turn.steeredMessages[0].text, 'guide ' + i);
    assert.equal(turn.commandCount, 1);
    assert.equal(turn.eventCount, 5);
    assert.equal('events' in turn || 'stderr' in turn || 'cwd' in turn || 'title' in turn, false);
  });
  turns[1].filesChanged[0].path = 'mutated';
  turns[1].steeredMessages[0].text = 'mutated';
  const full = store.getRun(ids[1]);
  assert.equal(full.prompt, 'ask 1' + huge);
  assert.equal(full.filesChanged[0].path, 'file.js');
  assert.equal(full.steeredMessages[0].text, 'guide 1');
  assert.equal(store.getRun(ids[0]).filesChanged[0].path, huge);
});

test('finished payloads share a six-entry LRU; listing and active runs never read cold snapshots', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-cache-'));
  const store = new RunStore({ dataDir });
  t.after(() => store.close());
  const active = store.createRun(runOptions);
  const ids = [];
  assert.equal(HOT_RUN_CACHE_SIZE, 6);
  for (let i = 0; i < 8; i++) {
    const run = store.createRun({ ...runOptions, prompt: 'prompt ' + i, conversationId: 'topic',
      conversationTitle: ' Release notes ' });
    store.addEvent(run.runId, log('event ' + i));
    store.finishRun(run.runId, { status: 'failed', stderr: 'stderr ' + i, finalOutput: 'reply ' + i, error: 'error ' + i });
    ids.push(run.runId);
  }
  const reads = t.mock.method(fs, 'readFileSync');
  assert.equal(store.listRuns().length, 9);
  assert.deepEqual(store.getThreadDialogues(ids).map(turn => turn.prompt), ids.map((_, i) => 'prompt ' + i));
  for (const summary of store.listRuns()) {
    for (const field of ['prompt', 'finalOutput', 'stderr', 'error', 'events']) assert.ok(!Object.hasOwn(summary, field));
  }
  store.getEvents(active.runId);
  for (const id of ids.slice(2)) store.getRun(id);
  assert.equal(reads.mock.callCount(), 0);
  const cold = store.getRun(ids[0]);
  assert.deepEqual([cold.prompt, cold.finalOutput, cold.stderr, cold.error, cold.conversationId, cold.conversationTitle],
    ['prompt 0', 'reply 0', 'stderr 0', 'error 0', 'topic', 'Release notes']);
  assert.equal(store.getEvents(ids[0]).events[1].data.text, 'event 0');
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(store.getEvents(ids[2]).events[1].data.text, 'event 2');
  assert.equal(reads.mock.callCount(), 2);
  reads.mock.restore();

  const reader = new RunStore({ dataDir });
  t.after(() => reader.close());
  const peerReads = t.mock.method(fs, 'readFileSync');
  assert.equal(reader.listRuns().find(run => run.runId === ids[0]).conversationTitle, 'Release notes');
  assert.deepEqual(reader.getThreadDialogues(ids).map(turn => [turn.finalOutput, turn.error]),
    ids.map((_, i) => ['reply ' + i, 'error ' + i]));
  assert.equal(peerReads.mock.callCount(), 0);
  assert.equal(reader.getRun(ids[0]).prompt, 'prompt 0');
  assert.equal(peerReads.mock.callCount(), 1);
});

test('cold discovery reads metadata prefixes and skips large command transcripts until requested', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-dialogue-prefix-'));
  const writer = new RunStore({ dataDir });
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const { runId } = writer.createRun({ ...runOptions, prompt: '检查 "events" ' + 'x'.repeat(i * 8000) });
    ids.push(runId);
    writer.addEvent(runId, { kind: 'command', status: 'completed', data: { command: 'test', output: 'z'.repeat(65536) } });
    writer.finishRun(runId, { status: 'completed', finalOutput: 'Ready ' + i });
  }
  writer.close();
  const reads = t.mock.method(fs, 'readFileSync');
  const reader = new RunStore({ dataDir });
  t.after(() => reader.close());
  assert.equal(reader.listRuns().length, ids.length);
  assert.deepEqual(reader.getThreadDialogues(ids).map(t => t.finalOutput), ['Ready 0', 'Ready 1', 'Ready 2']);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(reader.getEvents(ids[2]).events[1].data.output.length, 65536);
  assert.equal(reads.mock.callCount(), 1);
});

test('terminal external sessions rehydrate from the same disk tier and share its LRU budget', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-external-cache-'));
  const store = new RunStore({ dataDir });
  t.after(() => store.close());
  store.upsertExternal({ ...runOptions, runId: 'ext-example', threadId: 'example', status: 'completed',
    startedAt: 1, finishedAt: 2, filesChanged: [], eventCount: 1, finalOutput: 'external reply' },
  [{ seq: 1, ts: 2, kind: 'agent_message', data: { text: 'external reply' } }]);
  for (let i = 0; i < HOT_RUN_CACHE_SIZE; i++) {
    store.finishRun(store.createRun(runOptions).runId, { status: 'completed' });
  }
  const reads = t.mock.method(fs, 'readFileSync');
  assert.equal(store.getEvents('ext-example').events[0].data.text, 'external reply');
  assert.equal(store.getRun('ext-example').externalReadOnly, true);
  assert.equal(store.getRun('ext-example').finalOutput, 'external reply');
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(path.basename(reads.mock.calls[0].arguments[0]), 'ext-example.json');
});

test('a failed terminal write stays readable through eviction pressure and retries after disk recovery', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-write-retry-'));
  const store = new RunStore({ dataDir });
  t.after(() => store.close());
  const { runId } = store.createRun(runOptions);
  const open = fs.openSync;
  const block = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (String(file).includes(runId) && args[0] === 'wx') throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    return open(file, ...args);
  });
  t.mock.method(process.stderr, 'write', () => true);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  store.finishRun(runId, { status: 'completed', finalOutput: 'only complete copy' });
  for (let i = 0; i <= HOT_RUN_CACHE_SIZE; i++) {
    store.finishRun(store.createRun(runOptions).runId, { status: 'completed' });
  }
  store.sync();
  assert.equal(store.getRun(runId).finalOutput, 'only complete copy');
  block.mock.restore();
  t.mock.timers.tick(15_000);
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'runs', runId + '.json')));
  assert.equal(saved.run.finalOutput, 'only complete copy');
  assert.equal(saved.events.at(-1).kind, 'run_finished');
});

test('slower rollout readers cannot overwrite a newer external snapshot in another process', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-external-order-'));
  const first = new RunStore({ dataDir });
  const second = new RunStore({ dataDir });
  t.after(() => { first.close(); second.close(); });
  const run = { ...runOptions, runId: 'ext-example', threadId: 'example', status: 'completed',
    startedAt: 1, finishedAt: 2, filesChanged: [], eventCount: 1 };
  const publish = (store, offset, text, serviceTier) => store.upsertExternal({ ...run, finalOutput: text, serviceTier },
    [{ seq: 1, ts: 2, kind: 'agent_message', data: { text } }], { mtime: 42, offset });
  publish(first, 200, 'new');
  publish(second, 100, 'old', 'default');
  assert.equal(second.getRun(run.runId).finalOutput, 'new');
  assert.equal(second.getRun(run.runId).serviceTier, ''); // An older offset cannot supply the speed.
  publish(second, 200, 'other reader', 'priority');
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'runs', run.runId + '.json'), 'utf8'));
  assert.equal(saved.run.serviceTier, 'priority');
  assert.equal(saved.run.finalOutput, 'new');
  publish(first, 200, 'legacy reader');
  assert.equal(first.getRun(run.runId).serviceTier, 'priority');
  for (let i = 0; i < HOT_RUN_CACHE_SIZE; i++) {
    first.finishRun(first.createRun(runOptions).runId, { status: 'completed' });
  }
  assert.equal(first.getEvents(run.runId).events[0].data.text, 'new');
});

test('peer discovery keeps a finished CLI predecessor when the resumed bridge and its mirror arrive out of order', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-resume-order-'));
  const before = new RunStore({ dataDir });
  const peer = new RunStore({ dataDir });
  t.after(() => { before.close(); peer.close(); });
  const run = { ...runOptions, runId: 'ext-first', threadId: 'first', status: 'running', startedAt: 1,
    finishedAt: null, filesChanged: [], eventCount: 1 };
  const events = [{ seq: 1, ts: 1, kind: 'agent_message', data: { text: 'original answer' } }];
  before.upsertExternal(run, events); // This observer still considers the original CLI turn active.
  peer.upsertExternal({ ...run, status: 'completed', finishedAt: 2, finalOutput: 'original answer' }, events,
    { mtime: 2, offset: 100 });
  const bridge = peer.createRun({ ...runOptions, title: 'Follow-up', resumedFromThreadId: 'first' });
  peer.addEvent(bridge.runId, { kind: 'thread_started', data: { threadId: 'first' } });
  peer.finishRun(bridge.runId, { status: 'completed', finalOutput: 'bridge answer' });

  // The observer sees appended CLI rollout bytes before its periodic sibling scan.
  before.upsertExternal({ ...run, status: 'completed', finishedAt: bridge.startedAt + 20,
    eventCount: 2, finalOutput: 'bridge answer' }, [...events, { ...events[0], seq: 2 }], { mtime: 3, offset: 200 });
  const list = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...options) => {
    const entries = list(dir, ...options);
    return dir === path.join(dataDir, 'runs') ? entries.sort((a, b) => Number(b.startsWith('ext-')) - Number(a.startsWith('ext-'))) : entries;
  });
  const restarted = new RunStore({ dataDir });
  t.after(() => restarted.close());
  for (const store of [before, peer, restarted]) {
    assert.equal(store.listRuns().length, 2);
    assert.equal(store.getRun('ext-first').finalOutput, 'original answer');
    assert.deepEqual(store.getEvents('ext-first').events, events);
    assert.equal(store.getRun(bridge.runId).resumedFromThreadId, 'first');
  }
  const coldReader = new RunStore({ dataDir });
  t.after(() => coldReader.close());
  const read = t.mock.method(fs, 'readFileSync');
  coldReader.createRun({ ...runOptions, resumedFromThreadId: 'first' });
  assert.equal(read.mock.callCount(), 0); // Lineage comparisons use only resident summaries.
});

test('cold reads follow a staged snapshot published by a peer since the last scan', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-stage-race-'));
  const writer = new RunStore({ dataDir });
  const { runId } = writer.createRun(runOptions);
  t.mock.method(process.stderr, 'write', () => true);
  let staged, target;
  const lock = t.mock.method(fs, 'renameSync', (from, to) => {
    staged = from;
    target = to;
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  writer.finishRun(runId, { status: 'completed', finalOutput: 'staged reply' });
  writer.close();
  lock.mock.restore();
  const reader = new RunStore({ dataDir });
  t.after(() => reader.close());
  fs.renameSync(staged, target);
  assert.equal(reader.getRun(runId).finalOutput, 'staged reply');
  assert.equal(reader.getEvents(runId).events.at(-1).kind, 'run_finished');
});

test('sibling snapshot notifications wake other selections, settle terminal waits and reconcile removal', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-snapshot-sync-'));
  const observer = new RunStore({ dataDir, syncIntervalMs: 60_000 });
  const writer = new RunStore({ dataDir });
  t.after(() => { observer.close(); writer.close(); });
  const selected = observer.createRun(runOptions);
  const waitForSibling = () => observer.waitForChange(selected.runId, selected.eventCount, 2500);
  // Unref'ed waits deliberately don't keep the process alive.
  const deadline = setTimeout(() => {}, 10_000);
  t.after(() => clearTimeout(deadline));
  const created = waitForSibling();
  const sibling = writer.createRun(runOptions);
  await created;
  assert.equal(observer.getRun(sibling.runId).externalReadOnly, true);
  assert.equal(observer.finishRun(sibling.runId, { status: 'killed' }), null);
  const appended = waitForSibling();
  writer.addEvent(sibling.runId, log('sibling output'));
  await appended;
  assert.equal(observer.getEvents(sibling.runId).events.at(-1).data.text, 'sibling output');
  const terminal = observer.waitForRun(sibling.runId, 2500);
  writer.finishRun(sibling.runId, { status: 'completed', finalOutput: 'finished in another window' });
  assert.equal((await terminal).run.finalOutput, 'finished in another window');
  writer.clearFinishedRuns();
  observer.sync();
  assert.equal(observer.getRun(sibling.runId), null);
  assert.equal(observer.getRun(selected.runId).status, 'running');
});

test('paginates after the cursor and keeps monotonic sequence numbers through the 2000-event cap', () => {
  const store = new RunStore();
  const { runId } = store.createRun(runOptions);
  store.addEvent(runId, { kind: 'command', itemId: 'cmd', data: {} });
  for (let i = 0; i < 2_005; i++) store.addEvent(runId, log(String(i)));
  store.addEvent(runId, { kind: 'command', itemId: 'cmd', status: 'completed', data: { exitCode: 0 } });
  store.finishRun(runId, { status: 'completed' });
  assert.equal(store.getRun(runId).eventCount, 2_009);
  assert.equal(store.getRun(runId).commandCount, 1);

  const retained = store.getEvents(runId, 0, 10_000);
  assert.equal(retained.events.length, 2_000);
  assert.equal(retained.events[0].seq, 10);
  assert.equal(retained.events.at(-1).kind, 'run_finished');
  assert.equal(retained.nextSeq, 2_009);
  assert.equal(retained.hasMore, false);
  for (const [cursor, limit, expected, nextSeq, hasMore] of [
    [0, 3, [10, 11, 12], 12, true], [8, 1, [10], 10, true],
    [12, 3, [13, 14, 15], 15, true], [2_007, 200, [2_008, 2_009], 2_009, false],
    [2_009, 200, [], 2_009, false], [3_000, 200, [], 3_000, false],
    [11, 0, [], 11, true],
  ]) {
    const page = store.getEvents(runId, cursor, limit);
    assert.deepEqual(page.events.map(event => event.seq), expected);
    assert.equal(page.nextSeq, nextSeq);
    assert.equal(page.hasMore, hasMore);
  }
});

test('evicts the oldest finished run, even when an older active run exists', () => {
  const store = new RunStore();
  const active = store.createRun(runOptions);
  const finished = [];
  for (let i = 0; i < 50; i++) {
    const { runId } = store.createRun({ ...runOptions, title: String(i) });
    store.finishRun(runId, { status: 'completed' });
    finished.push(runId);
  }
  assert.equal(store.listRuns().length, 50);
  assert.equal(store.listRuns()[0].runId, finished.at(-1));
  assert.equal(store.listRuns().at(-1).runId, active.runId);
  assert.equal(store.getRun(finished[0]), null);
  assert.equal(store.getRun(finished[1]).status, 'completed');
  assert.equal(store.getRun(active.runId).status, 'running');
});

test('temporarily retains more than 50 active runs and trims when a run finishes', async () => {
  const store = new RunStore();
  const runs = Array.from({ length: 51 }, () => store.createRun(runOptions));
  assert.equal(store.listRuns().length, 51);
  const { runId } = runs[0];
  const waiter = store.waitForRun(runId, 2_000);
  store.finishRun(runId, { status: 'completed' });
  assert.equal((await waiter).run.runId, runId);
  assert.equal(store.listRuns().length, 50);
  assert.ok(store.listRuns().every(run => run.status === 'running'));
});

test('persists events and metadata, recovers stale runs once, and clears only finished disk history', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-store-test-'));
  const store = new RunStore({ dataDir });
  const finished = store.createRun({ ...runOptions, serviceTier: 'ultrafast' });
  const stale = store.createRun(runOptions);
  const runsDir = path.join(dataDir, 'runs');
  const diskRun = run => JSON.parse(fs.readFileSync(path.join(runsDir, `${run.runId}.json`), 'utf8'));
  assert.equal(diskRun(stale).run.status, 'running');
  store.addEvent(stale.runId, log('saved before crash'));
  store.addEvent(finished.runId, { kind: 'file_change', data: { changes: [{ path: 'new.js', kind: 'add' }] } });
  store.addEvent(finished.runId, { kind: 'turn_completed', data: { usage: { input_tokens: 8 } } });
  store.addEvent(finished.runId, { kind: 'agent_message', data: { text: 'survives restart' } });
  store.finishRun(finished.runId, { status: 'completed', exitCode: 0 });
  assert.equal(diskRun(finished).events.length, 5);
  assert.equal(diskRun(finished).run.serviceTier, 'ultrafast');

  const deadline = Date.now() + 2_000;
  while (diskRun(stale).events.length < 2 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(diskRun(stale).events.length, 2);
  // Simulate the original bridge exiting without its process-close callback.
  store.close();
  const deadPid = require('node:child_process').spawnSync(process.execPath, ['-e', '']).pid;
  const crashed = diskRun(stale);
  delete crashed.run.serviceTier; // Simulate a snapshot written before speed telemetry.
  delete crashed.run.context;
  crashed.ownerPid = deadPid;
  fs.writeFileSync(path.join(runsDir, stale.runId + '.json'), JSON.stringify(crashed));
  const reloaded = new RunStore({ dataDir });
  assert.deepEqual(reloaded.getRun(finished.runId), store.getRun(finished.runId));
  assert.deepEqual(reloaded.getEvents(finished.runId), store.getEvents(finished.runId));
  assert.equal(reloaded.listRuns().find(run => run.runId === finished.runId).serviceTier, 'ultrafast');
  assert.equal(reloaded.getRun(stale.runId).serviceTier, '');
  assert.equal(reloaded.getRun(stale.runId).context, null);
  assert.equal(reloaded.listRuns().find(run => run.runId === stale.runId).context, null);
  assert.equal(reloaded.listRuns().find(run => run.runId === stale.runId).serviceTier, '');
  assert.equal(reloaded.getRun(stale.runId).status, 'failed');
  assert.equal(reloaded.getRun(stale.runId).error, 'Bridge server restarted while run was in progress');
  assert.equal(diskRun(stale).events.at(-1).kind, 'run_finished');
  assert.equal(new RunStore({ dataDir }).getEvents(stale.runId).events.length, 3);

  const active = reloaded.createRun(runOptions);
  assert.equal(reloaded.clearFinishedRuns(), 2);
  assert.equal(reloaded.clearFinishedRuns(), 0);
  assert.deepEqual(fs.readdirSync(runsDir), [`${active.runId}.json`]);
  assert.deepEqual(reloaded.listRuns().map(run => run.status), ['running']);
  assert.equal(diskRun(active).run.status, 'running');
  reloaded.finishRun(active.runId, { status: 'completed' });
});

test('runner uses safe CLI flags and streams split UTF-8, CRLF and unterminated lines', async () => {
  const fixture = fakeRunner({
    mode: 'review', sandbox: 'workspace-write', cwd: '.', model: 'gpt-6.2-sol', reasoningEffort: 'high',
    serviceTier: 'fast', localConfig: { serviceTier: 'ultrafast' },
  });
  const { runStore, child, run, invocation } = fixture;
  const { runId } = run;
  assert.equal(invocation.binary, 'fixture-codex');
  assert.equal(invocation.spawnOptions.cwd, process.cwd());
  assert.equal(invocation.spawnOptions.detached, process.platform !== 'win32');
  assert.deepEqual(invocation.args, [
    'exec', '--json', '--model', 'gpt-6.2-sol', '--sandbox', 'read-only', '-C', process.cwd(), '-c',
    'model_reasoning_effort="high"', '-c', 'service_tier="priority"', '-o', invocation.outFile, '--skip-git-repo-check', '-',
  ]);
  assert.equal(fixture.prompt, 'hello, 世界\nsecond line');
  assert.equal(child.stdin.writableEnded, true);
  assert.equal(run.sandbox, 'read-only');
  assert.equal(run.reasoningEffort, 'high');
  assert.equal(run.serviceTier, 'priority');

  const waiting = runStore.waitForRun(runId, 5_000);
  const message = Buffer.from(
    'stdout starting\r\n{"type":"thread.started","thread_id":"thread-1"}\n' +
    '{"type":"item.completed","item":{"type":"agent_message","id":"item_0","text":"世界😀"}}\r\n',
  );
  const split = message.indexOf(Buffer.from('世')) + 1;
  child.stdout.write(message.subarray(0, split));
  child.stdout.write(message.subarray(split, -1));
  child.stdout.write(message.subarray(-1));
  const diagnostic = Buffer.from('ERROR stderr 雪\r\nplain stderr\nlast stderr');
  const stderrSplit = diagnostic.indexOf(Buffer.from('雪')) + 2;
  child.stderr.write(diagnostic.subarray(0, stderrSplit));
  child.stderr.write(diagnostic.subarray(stderrSplit));
  child.stdout.write('{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":3}}');
  fs.writeFileSync(invocation.outFile, 'fallback should lose to the JSONL message');
  child.emit('close', 0, null);
  const { run: completed } = await waiting;
  assert.equal(completed.finalOutput, '世界😀');
  assert.equal(completed.threadId, 'thread-1');
  assert.equal(completed.stderr, 'ERROR stderr 雪\nplain stderr\nlast stderr');
  assert.deepEqual(completed.usage, { input_tokens: 5, output_tokens: 3 });
  const events = runStore.getEvents(runId).events;
  assert.deepEqual(events.map(event => event.kind), [
    'run_started', 'system_log', 'thread_started', 'agent_message', 'system_log', 'system_log',
    'turn_completed', 'system_log', 'run_finished',
  ]);
  assert.deepEqual(events.filter(event => event.kind === 'system_log').map(event => event.data.level),
    ['info', 'error', 'info', 'info']);
  assert.ok(events.every(event => Number.isInteger(event.ts)));
  assert.equal(killRun(runId), false);
  assert.equal(fs.existsSync(path.dirname(invocation.outFile)), false);
});

test('runner honors all effort levels and supports explicit ephemeral and Git check options', () => {
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
    assert.equal(clampReasoningEffort(effort), effort);
  }
  assert.equal(clampReasoningEffort('extra_high'), 'xhigh');
  assert.equal(clampReasoningEffort('unknown'), 'medium');
  assert.equal(clampReasoningEffort('low', 'high'), 'low');
  const { run, child, invocation } = fakeRunner({
    model: 'fixture-model', reasoningEffort: 'max', ephemeral: true, skipGitRepoCheck: false,
  });
  child.emit('close', 0, null);
  assert.equal(run.model, 'fixture-model');
  assert.equal(run.reasoningEffort, 'max');
  assert.equal(run.sandbox, 'workspace-write');
  assert.ok(invocation.args.includes('--ephemeral'));
  assert.ok(!invocation.args.includes('--skip-git-repo-check'));
});

test('resumed runs set sandbox via config, use spawn cwd and retain their parent thread', () => {
  for (const [mode, sandbox] of [['exec', 'workspace-write'], ['review', 'read-only']]) {
    const { run, runStore, child, invocation, prompt } = fakeRunner({
      resumeThreadId: ' thread-one ', mode, sandbox: 'workspace-write', model: 'fixture',
      reasoningEffort: 'extra_high', serviceTier: 'standard', localConfig: { serviceTier: 'priority' },
      cwd: '.', ephemeral: true,
    });
    child.stdout.write('{"type":"thread.started","thread_id":"thread-returned-by-codex"}\n');
    child.emit('close', 0, null);
    assert.deepEqual(invocation.args, [
      'exec', 'resume', '--json', '--model', 'fixture', '-c', 'model_reasoning_effort="xhigh"',
      '-c', 'service_tier="default"', '-c', `sandbox_mode="${sandbox}"`, '-o', invocation.outFile,
      '--skip-git-repo-check', '--ephemeral', 'thread-one', '-',
    ]);
    assert.equal(invocation.spawnOptions.cwd, process.cwd());
    assert.equal(prompt, 'hello, 世界\nsecond line');
    assert.equal(run.resumedFromThreadId, 'thread-one');
    assert.equal(runStore.getRun(run.runId).threadId, 'thread-returned-by-codex');
    assert.equal(runStore.listRuns()[0].resumedFromThreadId, 'thread-one');
    assert.equal(runStore.listRuns()[0].serviceTier, 'default');
  }
});

test('runner resolves explicit, environment, local and mode-specific defaults in order', t => {
  let settings = 'model = "local-model"\nmodel_reasoning_effort = "ultra"';
  const readFile = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (filename, ...args) =>
    path.basename(filename) === 'config.toml' ? settings : readFile(filename, ...args));
  const savedEnv = process.env.max_effort;
  t.after(() => {
    if (savedEnv === undefined) delete process.env.max_effort;
    else process.env.max_effort = savedEnv;
  });
  function check(options, model, effort) {
    const { child, run, invocation } = fakeRunner(options);
    child.emit('close', 0, null);
    assert.equal(run.model, model);
    assert.equal(run.reasoningEffort, effort);
    assert.equal(invocation.args[invocation.args.indexOf('--model') + 1], model);
    assert.ok(invocation.args.includes(`model_reasoning_effort="${effort}"`));
  }
  delete process.env.max_effort;
  check({}, 'local-model', 'ultra');
  check({ model: 'auto', reasoningEffort: 'auto', mode: 'review' }, 'local-model', 'ultra');
  process.env.max_effort = 'max';
  check({ reasoningEffort: 'auto' }, 'local-model', 'max');
  check({ model: 'explicit', reasoningEffort: 'low' }, 'explicit', 'low');
  process.env.max_effort = 'unrecognized';
  check({ model: 'explicit' }, 'explicit', 'ultra');
  settings = 'model = broken';
  check({ mode: 'review' }, 'gpt-6.2-sol', 'high');
  check({}, 'gpt-6.2-sol', 'medium');
});

test('new and resumed runs pass the tier supported by the effective model, including ultrafast', () => {
  const availableModels = [
    { slug: 'astra', serviceTiers: ['default', 'priority', 'ultrafast'] },
    { slug: 'terra', serviceTiers: ['default', 'priority'] },
  ];
  for (const resumeThreadId of [undefined, 'earlier']) {
    for (const [model, expected] of [['astra', 'ultrafast'], ['terra', 'priority']]) {
      const { child, run, runStore, invocation } = fakeRunner({ resumeThreadId, model, availableModels,
        localConfig: { serviceTier: 'default' }, serviceTier: 'ultrafast' });
      child.emit('close', 0, null);
      const overrides = invocation.args.filter((arg, index, all) => all[index - 1] === '-c' && arg.startsWith('service_tier='));
      assert.deepEqual(overrides, [`service_tier="${expected}"`]);
      assert.equal(runStore.getRun(run.runId).serviceTier, expected);
      assert.equal(runStore.listRuns()[0].serviceTier, expected);
    }
  }
});

test('binary resolution prefers an existing override and picks the newest Windows install', () => {
  const oldLocal = process.env.LOCALAPPDATA;
  const oldCli = process.env.CODEX_CLI_PATH;
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bin-test-'));
  const candidates = ['old', 'new'].map((folder, index) => {
    const dir = path.join(local, 'OpenAI', 'Codex', 'bin', folder);
    fs.mkdirSync(dir, { recursive: true });
    const candidate = path.join(dir, 'codex.exe');
    fs.writeFileSync(candidate, '');
    fs.utimesSync(candidate, 1, 1 + index);
    return candidate;
  });
  try {
    process.env.LOCALAPPDATA = local;
    process.env.CODEX_CLI_PATH = candidates[0];
    assert.equal(resolveCodexBinary('win32'), candidates[0]);
    process.env.CODEX_CLI_PATH = path.join(local, 'absent.exe');
    assert.equal(resolveCodexBinary('win32'), candidates[1]);
    process.env.LOCALAPPDATA = path.join(local, 'absent-install');
    assert.equal(resolveCodexBinary('win32'), 'codex.exe');
  } finally {
    if (oldLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = oldLocal;
    if (oldCli === undefined) delete process.env.CODEX_CLI_PATH;
    else process.env.CODEX_CLI_PATH = oldCli;
  }
});

test('runner preserves one killed terminal transition across a synchronous close and late error', async () => {
  const { runStore, run, child, invocation } = fakeRunner();
  const waiting = runStore.waitForRun(run.runId, 5_000);
  assert.equal(killRun(run.runId), true);
  child.emit('error', new Error('late error'));
  child.stdout.write('late stdout\n');
  assert.equal(killRun(run.runId), false);
  assert.equal(child.kills, 1);
  assert.equal((await waiting).run.status, 'killed');
  assert.deepEqual(runStore.getEvents(run.runId).events.map(event => event.kind), ['run_started', 'run_finished']);
  assert.equal(fs.existsSync(path.dirname(invocation.outFile)), false);
});

test('runner clamps timeout and settles once when termination races with close and error', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { runStore, run, child, invocation } = fakeRunner({ timeoutMs: 1 });
  t.mock.timers.tick(4_999);
  assert.equal(runStore.getRun(run.runId).status, 'running');
  t.mock.timers.tick(1);
  child.emit('error', new Error('after timeout'));
  assert.equal(killRun(run.runId), false);
  assert.equal(child.kills, 1);
  assert.equal(runStore.getRun(run.runId).status, 'timed_out');
  assert.match(runStore.getRun(run.runId).error, /5000 ms/);
  assert.equal(runStore.getEvents(run.runId).events.filter(event => event.kind === 'run_finished').length, 1);
  assert.equal(fs.existsSync(path.dirname(invocation.outFile)), false);
});

test('runner uses the output file fallback and cleans up on close, spawn error and synchronous spawn failure', () => {
  for (const result of ['close', 'error']) {
    const { runStore, run, child, invocation } = fakeRunner();
    fs.writeFileSync(invocation.outFile, 'file fallback ✓');
    if (result === 'error') child.emit('error', new Error('spawn ENOENT'));
    child.emit('close', result === 'error' ? -1 : 0, null);
    const finished = runStore.getRun(run.runId);
    assert.equal(finished.finalOutput, 'file fallback ✓');
    assert.equal(finished.status, result === 'error' ? 'failed' : 'completed');
    assert.equal(finished.error, result === 'error' ? 'spawn ENOENT' : null);
    assert.equal(finished.eventCount, 2);
    assert.equal(fs.existsSync(path.dirname(invocation.outFile)), false);
  }

  let output;
  const runStore = new RunStore();
  const failed = startCodexRun({
    runStore, prompt: 'test', codexBinOverride: 'fixture-codex', transport: 'exec',
    spawnImpl(binary, args) {
      output = args[args.indexOf('-o') + 1];
      throw new Error('synchronous spawn failure');
    },
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'synchronous spawn failure');
  assert.equal(fs.existsSync(path.dirname(output)), false);
});
