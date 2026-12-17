'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const { ExternalSessionWatcher, writerIsActive, readThreadRolloutContext, readLatestRolloutQuota } = require('../src/external-session-watcher');
const { RunStore } = require('../src/run-store');

const start = new Date(2026, 11, 7, 12).getTime();
const iso = (ms = 0) => new Date(start + ms).toISOString();
const record = (type, payload, ms) => JSON.stringify({ timestamp: iso(ms), type, payload }) + '\n';
const event = (type, fields = {}, ms) => record('event_msg', { type, ...fields }, ms);
const item = (type, fields) => event('item_completed', { item: { type, ...fields } });
const meta = (id, fields) => record('session_meta', { id, cwd: '/one', timestamp: iso(), ...fields });
const begin = (trigger = 'exec') => event('task_started', { turn_attribution: { turn_trigger: trigger } });

// A byte-addressed rollout fixture lets tests split an append inside a UTF-8
// character, advance file time independently, and inspect every actual read range.
function fixture(t, onRateLimits) {
  const codexHome = path.join(os.tmpdir(), 'virtual-codex-home');
  const today = path.join(codexHome, 'sessions', '2026', '12', '07');
  const yesterday = path.join(today, '..', '06');
  const dirs = new Set([today, yesterday]);
  const files = new Map();
  const handles = new Map();
  const reads = [];
  let fd = 0;
  let clock = start;
  let lockHeld = false;
  const ioError = code => Object.assign(new Error(code), { code });
  t.mock.method(fs, 'readdirSync', dir => {
    if (!dirs.has(dir)) throw ioError('ENOENT');
    return [...files.keys()].filter(file => path.dirname(file) === dir).map(file => path.basename(file));
  });
  t.mock.method(fs, 'lstatSync', file => {
    const f = files.get(file);
    if (!f) throw ioError('ENOENT');
    return { isFile: () => true, size: f.bytes.length, mtimeMs: f.time, ino: 1 };
  });
  t.mock.method(fs, 'openSync', (file, flags) => {
    assert.equal(flags, 'r');
    if (!files.has(file) && !file.endsWith('.lock')) throw ioError('ENOENT');
    handles.set(++fd, file);
    return fd;
  });
  t.mock.method(fs, 'readSync', (descriptor, buffer, offset, length, pos) => {
    const file = handles.get(descriptor);
    if (file?.endsWith('.lock')) {
      if (lockHeld) throw ioError('EBUSY');
      return 0;
    }
    reads.push({ file, pos, length });
    return files.get(file).bytes.copy(buffer, offset, pos, pos + length);
  });
  t.mock.method(fs, 'closeSync', descriptor => assert.ok(handles.delete(descriptor)));
  const store = new RunStore();
  const watcher = new ExternalSessionWatcher({ store, codexHome, now: () => clock, onRateLimits });
  t.after(() => { watcher.close(); assert.equal(handles.size, 0); });
  function write(name, source, dir = today) {
    const file = path.join(dir, 'rollout-' + name + '.jsonl');
    files.set(file, { bytes: Buffer.from(source), time: clock });
    return file;
  }
  function append(file, source) {
    const f = files.get(file);
    f.bytes = Buffer.concat([f.bytes, Buffer.from(source)]);
    f.time = clock;
  }
  return { store, watcher, write, append, files, reads, handles, today, yesterday,
    setTime(value) { clock = value; }, setLock(held) { lockHeld = held; } };
}

test('forwards rate limits once for external sessions and bridge telemetry without token usage', t => {
  const samples = [];
  const f = fixture(t, (...args) => samples.push(args));
  const owned = f.store.createRun({ threadId: 'owned', mode: 'exec' });
  const limits = { primary: { used_percent: 15 } };
  const token = ms => event('token_count', { info: null, rate_limits: limits }, ms);
  const external = f.write('other', meta('other') + begin() + token(20));
  f.write('owned', meta('owned') + begin() + token(30));
  f.watcher.scan();
  f.append(external, event('token_count', { rate_limits: null }));
  f.watcher.scan();
  assert.deepEqual(samples, [[limits, 'rollout', start + 20], [limits, 'rollout', start + 30]]);
  assert.equal(f.store.getEvents(owned.runId).events.length, 1);
  assert.equal(f.store.getRun('ext-other').usage, null);
});

test('quota seed reads a bounded tail of the newest rollout, including resumed files from yesterday', t => {
  const f = fixture(t);
  const read = () => readLatestRolloutQuota({ codexHome: f.watcher.codexHome, now: () => start });
  assert.equal(read(), null);
  const token = (used, ms) => event('token_count', { rate_limits: { primary: { used_percent: used } } }, ms);
  f.write('other', meta('other') + token(1, 1));
  f.setTime(start + 100);
  const latest = f.write('older', meta('older') + 'x'.repeat(2 * 1024 * 1024) + '\n' + token(11, 10)
    + token(16, 20) + event('token_count', { rate_limits: null }) + '{"rate_limits":', f.yesterday);
  const seed = read();
  assert.equal(seed.primary.remainingPercent, 84);
  assert.equal(seed.updatedAt, start + 20);
  assert.equal(seed.source, 'rollout');
  assert.equal(f.reads.length, 1);
  assert.equal(f.reads[0].file, latest);
  assert.ok(f.reads[0].pos > 0 && f.reads[0].length <= 65536);
  f.setTime(start + 200);
  f.write('today', token(27, 100).trimEnd());
  assert.equal(read().primary.remainingPercent, 73);
});

test('maps root rollout records to run metadata and the bridge timeline', async t => {
  const f = fixture(t);
  const usage = { input_tokens: 30, cached_input_tokens: 21, output_tokens: 10, reasoning_output_tokens: 5 };
  const file = f.write('thread', [
    meta('thread'), begin(),
    record('turn_context', { cwd: '/workspace', model: 'initial', effort: 'medium', sandbox_policy: { type: 'read-only' } }),
    event('thread_settings_applied', { thread_settings: { model: 'sol', reasoning_effort: 'xhigh',
      permission_profile: { type: 'workspace-write' } } }),
    record('response_item', { type: 'configuration_update', reasoning: { effort: 'high' } }),
    item('UserMessage', { content: [{ type: 'image', text: 'ignored' }, { type: 'input_text', text: '\nReview this\nsecond line' }] }),
    item('AgentMessage', { id: 'msg', content: [{ type: 'Text', text: 'One' }, { type: 'output_text', text: 'Two' }] }),
    item('CommandExecution', { id: 'cmd', command: ['node', '-v'], aggregated_output: 'v22', exit_code: 0,
      started_at_ms: start + 100, completed_at_ms: start + 220 }),
    item('CommandExecution', { command: 'exit 1', exit_code: 1, duration: { secs: 2, nanos: 500000000 } }),
    item('FileChange', { changes: { 'a.js': { type: 'add', unified_diff: '+x' } } }),
    item('FileChange', { changes: [{ path: 'a.js', kind: 'update' }, { path: 'b.js', kind: 'delete' }] }),
    item('Reasoning', { summary_text: ['A', 'B'], raw_content: ['ignored'] }),
    item('Reasoning', { summary_text: [], raw_content: [{ text: 'raw' }] }),
    item('SubAgentActivity', { kind: 'spawn', agent_path: 'worker', model: 'sol', reasoning_effort: 'low' }),
    item('Extension', { kind: 'web.search', query: 'Codex' }),
    item('Extension', { kind: 'custom' }),
    item('ImageView', { path: 'image.png' }), event('token_count', { info: { total_token_usage: usage } }),
  ].join(''));
  f.watcher.scan();
  const id = 'ext-thread';
  const run = f.store.getRun(id);
  assert.equal(run.externalReadOnly, true);
  assert.equal(run.source, 'external');
  assert.equal(run.startedAt, start);
  assert.equal(run.status, 'running');
  assert.equal(run.threadId, 'thread');
  assert.equal(run.title, 'Review this');
  assert.equal(run.prompt, '\nReview this\nsecond line');
  assert.equal(run.finalOutput, 'One\nTwo');
  assert.deepEqual([run.model, run.reasoningEffort, run.sandbox, run.cwd], ['sol', 'high', 'workspace-write', '/workspace']);
  assert.deepEqual(run.usage, usage);
  assert.equal(run.commandCount, 2);
  assert.deepEqual(run.filesChanged, [{ path: 'a.js', kind: 'update' }, { path: 'b.js', kind: 'delete' }]);
  const { events } = f.store.getEvents(id);
  assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i + 1));
  assert.deepEqual(events.filter(e => e.kind === 'reasoning').map(e => e.data.text), ['A\nB', 'raw']);
  const [c, failed] = events.filter(e => e.kind === 'command');
  assert.deepEqual([c.itemId, c.startedAt, c.durationMs], ['cmd', start + 100, 120]);
  assert.deepEqual(c.data, { command: 'node -v', output: 'v22', exitCode: 0 });
  assert.equal(failed.durationMs, 2500);
  assert.equal(failed.status, 'failed');
  assert.equal(events.find(e => e.kind === 'file_change').data.changes[0].unified_diff, '+x');
  assert.equal(events.find(e => e.kind === 'web_search').data.query, 'Codex');
  assert.deepEqual(events.filter(e => e.kind === 'tool_call').map(e => e.data), [
    { server: 'subagent', tool: 'spawn', result: 'worker · sol · low' },
    { server: 'extension', tool: 'custom' }, { server: 'codex', tool: 'image_view', result: 'image.png' },
  ]);
  const wait = f.store.waitForRun(id);
  const change = f.store.waitForChange(id, run.eventCount, 2500);
  f.append(file, event('task_complete', {}, 1500));
  f.watcher.scan();
  await change;
  const finished = (await wait).run;
  assert.deepEqual([finished.status, finished.finishedAt, finished.durationMs], ['completed', start + 1500, 1500]);
  // Later turns continue the existing cursor and retained timeline after terminal buffer release.
  f.append(file, begin() + item('UserMessage', { content: [{ type: 'text', text: 'Again' }] }));
  f.watcher.scan();
  assert.equal(f.store.getRun(id).status, 'running');
  assert.equal(f.store.getRun(id).title, 'Again');
  assert.equal(f.store.getEvents(id).events[1].data.text, 'One\nTwo');
  f.append(file, event('turn_aborted', { reason: 'interrupted' }));
  f.watcher.scan();
  assert.equal(f.store.getRun(id).status, 'killed');
  f.append(file, begin() + event('turn_aborted', { reason: 'other' }));
  f.watcher.scan();
  assert.equal(f.store.getRun(id).status, 'failed');
});

test('external timelines and bridge-only telemetry deduplicate both compaction record orders', t => {
  const f = fixture(t);
  const owned = f.store.createRun({ threadId: 'bridge', mode: 'exec' });
  const source = begin() + record('turn_context', { model: 'gpt-6.2-astra', turn_id: 't1' })
    + event('token_count', { info: { model_context_window: 200000, last_token_usage: { total_tokens: 180000 },
      total_token_usage: { input_tokens: 400000 } } })
    + record('compacted', {}, 50)
    + event('item_completed', { turn_id: 't1', item: { type: 'ContextCompaction', id: 'a' } }, 3000)
    + record('turn_context', { model: 'gpt-6.2-astra', turn_id: 't2' }, 3100)
    + event('item_completed', { turn_id: 't2', item: { type: 'ContextCompaction', id: 'b' } }, 3100)
    + record('compacted', {}, 3120)
    + event('token_count', { info: { last_token_usage: { input_tokens: 15000, output_tokens: 5000 } } }, 3300)
    + event('turn_complete', {}, 3400);
  f.write('now-bridge', meta('bridge') + source);
  f.write('now-other', meta('other') + source, f.yesterday);
  f.watcher.scan();
  assert.deepEqual(f.store.listRuns().map(run => run.runId).sort(), [owned.runId, 'ext-other'].sort());
  assert.equal(f.store.getEvents(owned.runId).events.length, 1);
  const run = f.store.getRun('ext-other');
  assert.deepEqual(run.usage, { input_tokens: 400000 });
  assert.equal(f.store.getEvents(run.runId).events.filter(e => e.kind === 'context_compaction' && e.status === 'completed').length, 2);
  assert.equal(run.context.usedTokens, 20000);
  assert.equal(run.context.windowTokens, 258400);
  assert.equal(run.context.compactionCount, 2);
  assert.equal(run.context.lastCompactedAt, start + 3100);
  assert.equal(run.context.updatedAt, start + 3300);
  assert.deepEqual(f.store.getRun(owned.runId).context, run.context);
  for (const id of ['other', 'bridge']) {
    assert.deepEqual(readThreadRolloutContext(id, { now: start, codexHome: path.dirname(f.watcher.root) }), run.context);
  }
});

test('rollout handoff follows the post-compact reading and later compaction markers', t => {
  const f = fixture(t);
  const tokens = (total_tokens, ts) => event('token_count', { info: {
    model_context_window: 1000, last_token_usage: { total_tokens },
  } }, ts);
  const file = f.write('now-handoff', meta('handoff') + begin() + tokens(880, 1) + record('compacted', {}, 2));
  const read = () => {
    f.watcher.scan();
    const context = f.store.getRun('ext-handoff').context;
    assert.deepEqual(readThreadRolloutContext('handoff', { now: start, codexHome: path.dirname(f.watcher.root) }), context);
    return context;
  };
  assert.equal(read().handoffRecommended, false);
  f.append(file, tokens(650, 3));
  assert.equal(read().handoffRecommended, true);
  f.append(file, tokens(710, 4));
  assert.equal(read().handoffRecommended, false);
  f.append(file, record('compacted', {}, 5));
  assert.equal(read().handoffRecommended, true);
  f.append(file, begin() + tokens(660, 6));
  assert.equal(read().handoffRecommended, false);
});

test('synchronous refresh finds older dates, tails appends and ignores unfinished JSON', t => {
  const f = fixture(t);
  const file = f.write('stamp-late-thread', meta('late-thread') + record('turn_context', { model: 'custom' })
    + event('token_count', { info: { last_token_usage: { total_tokens: 700 }, model_context_window: 1000 } }, 1));
  const day = 24 * 60 * 60 * 1000;
  const codexHome = path.dirname(f.watcher.root);
  const read = () => readThreadRolloutContext('late-thread', { now: () => start + day * 13, codexHome });
  assert.deepEqual([read().status, read().windowTokens], ['warn', 1000]);
  const reads = f.reads.length;
  read();
  assert.equal(f.reads.length, reads);
  const line = event('token_count', { info: { last_token_usage: { total_tokens: 880 }, model_context_window: 1000 } }, 2);
  f.append(file, line.slice(0, -15));
  assert.equal(read().usedTokens, 700);
  f.append(file, line.slice(-15, -1));
  assert.equal(read().status, 'critical');
  f.append(file, '\n' + record('compacted', {}, 3));
  assert.equal(read().compactionCount, 1);
  assert.equal(readThreadRolloutContext('late-thread', { codexHome, now: start + day * 14 }).compactionCount, 1);
  assert.equal(readThreadRolloutContext('late-thread', { codexHome, now: start + day * 15 }), null);
  assert.equal(readThreadRolloutContext('../late-thread', { codexHome }), null);
});

test('compaction replacement histories can exceed the timeline line-size limit', t => {
  const f = fixture(t);
  const id = 'large-compact';
  f.write('stamp-' + id, meta(id) + begin() +
    event('token_count', { info: { last_token_usage: { total_tokens: 100 }, model_context_window: 150 } }) +
    record('compacted', { replacement_history: ['a'.repeat(17 * 1024 * 1024)] }, 99));
  f.watcher.scan();
  f.watcher.scan();
  f.watcher.scan();
  const telemetry = f.store.getRun('ext-' + id).context;
  assert.equal(telemetry.compactionCount, 1);
  assert.equal(telemetry.lastCompactedAt, start + 99);
  assert.equal(f.store.getEvents('ext-' + id).events.at(-1).kind, 'context_compaction');
  assert.deepEqual(readThreadRolloutContext(id, { now: start, codexHome: path.dirname(f.watcher.root) }), telemetry);
});

test('tails multi-megabyte files once and buffers UTF-8 and incomplete lines across scans', t => {
  const f = fixture(t);
  const prefix = meta('long') + begin() + record('response_item', { type: 'irrelevant', data: 'a'.repeat(4 * 1024 * 1024) });
  const message = Buffer.from(item('AgentMessage', { content: [{ type: 'text', text: '你好' }] }));
  const split = message.indexOf('你') + 1;
  const file = f.write('long', Buffer.concat([Buffer.from(prefix), message.subarray(0, split)]));
  f.watcher.scan();
  assert.equal(f.store.getRun('ext-long').finalOutput, '');
  const readCount = f.reads.length;
  assert.ok(readCount > 1);
  f.watcher.scan();
  assert.equal(f.reads.length, readCount);
  const oldEnd = f.files.get(file).bytes.length;
  f.append(file, message.subarray(split));
  f.watcher.scan();
  assert.deepEqual(f.reads.slice(readCount), [{ file, pos: oldEnd, length: message.length - split }]);
  assert.equal(f.store.getRun('ext-long').finalOutput, '你好');
  assert.equal(f.handles.size, 0);
});

test('reports the latest observed model, effort and speed even when settings precede task_started', t => {
  const f = fixture(t);
  const file = f.write('tiers', meta('tiers') +
    event('thread_settings_applied', { thread_settings: { model: 'sol', reasoning_effort: 'ultra', service_tier: 'ultrafast' } }) +
    begin() + record('turn_context', { model: 'sol', effort: 'ultra' }));
  const check = (model, effort, tier) => {
    f.watcher.scan();
    for (const run of [f.store.getRun('ext-tiers'), f.store.listRuns()[0]]) {
      assert.deepEqual([run.model, run.reasoningEffort, run.serviceTier], [model, effort, tier]);
    }
  };
  check('sol', 'ultra', 'ultrafast');
  f.append(file, record('turn_context', { model: 'terra', effort: 'high', service_tier: 'priority' }) +
    event('task_complete'));
  check('terra', 'high', 'priority');
  f.append(file, begin() + event('thread_settings_applied', { thread_settings: { service_tier: 'default' } }) +
    record('turn_context', { service_tier: null }));
  check('terra', 'high', 'default');
});

test('discovers both dates, excludes children and non-exec turns and deduplicates early and late bridge IDs', t => {
  const f = fixture(t);
  const bridgeThread = (threadId) => {
    const run = f.store.createRun({ title: 'bridge', cwd: '/one', prompt: '' });
    f.store.addEvent(run.runId, { kind: 'thread_started', data: { threadId } });
  };
  bridgeThread('owned');
  f.write('owned', meta('owned') + begin());
  f.write('sub', meta('child', { parent_thread_id: 'parent' }) + begin());
  f.write('desktop', meta('desktop') + begin('user'));
  f.write('idle', meta('idle', { originator: 'codex_exec' }));
  f.write('old', record('session_meta', { session_id: 'yesterday', source: 'exec' }) +
    event('task_started') + event('turn_complete'), f.yesterday);
  const late = f.write('new', meta('new') + begin());
  f.watcher.scan();
  assert.deepEqual(f.store.listRuns().map(r => r.threadId).sort(), ['new', 'owned', 'yesterday']);
  assert.equal(f.store.getRun('ext-yesterday').status, 'completed');
  bridgeThread('new');
  f.append(late, event('task_complete'));
  f.watcher.scan();
  assert.equal(f.store.getRun('ext-new'), null);
  assert.equal(f.store.listRuns().filter(r => r.threadId === 'new').length, 1);
});

test('bounds startup replay and waits for the tail before publishing status', t => {
  const f = fixture(t);
  f.write('large', meta('large') + begin() +
    record('world_state', { data: 'a'.repeat(9 * 1024 * 1024) }) + event('task_complete'));
  f.watcher.scan();
  assert.equal(f.store.getRun('ext-large'), null);
  const end = f.reads.reduce((sum, r) => sum + r.length, 0);
  assert.ok(end > 0 && end < 9 * 1024 * 1024);
  const count = f.reads.length;
  f.watcher.scan();
  assert.equal(f.reads[count].pos, end);
  assert.equal(f.store.getRun('ext-large').status, 'completed');
  f.store.clearFinishedRuns();
  f.watcher.scan();
  assert.equal(f.store.getRun('ext-large'), null);
});

test('a bridge resume preserves the previous CLI dialogue and stops tailing its continuation', t => {
  const f = fixture(t);
  t.mock.method(Date, 'now', () => start + 500);
  const file = f.write('earlier', meta('earlier') + begin()
    + item('UserMessage', { content: [{ type: 'text', text: 'Original CLI prompt' }] })
    + item('AgentMessage', { content: [{ type: 'text', text: 'Original CLI reply' }] })
    + event('task_complete', {}, 500));
  f.watcher.scan();
  const original = f.store.getRun('ext-earlier');
  const earlierEvents = f.store.getEvents('ext-earlier');
  const bridge = f.store.createRun({ title: 'Follow-up', cwd: original.cwd, resumedFromThreadId: 'earlier' });
  const reads = f.reads.length;
  f.append(file, begin() + item('UserMessage', { content: [{ type: 'text', text: 'Follow-up' }] }));
  f.watcher.scan();
  assert.equal(f.reads.length, reads);
  f.store.addEvent(bridge.runId, { kind: 'thread_started', data: { threadId: 'earlier' } });
  f.watcher.scan();
  assert.deepEqual(f.store.getRun('ext-earlier'), original);
  assert.deepEqual(f.store.getEvents('ext-earlier'), earlierEvents);
  assert.equal(f.store.listRuns().length, 2);
});

test('infers an inactive writer, recovers on activity, and treats explicit completion as authoritative', t => {
  const f = fixture(t);
  const id = '11223344-1122-3344-5566-112233445566';
  const run = () => f.store.getRun('ext-' + id);
  const file = f.write('stale', meta(id) + begin());
  f.watcher.scan();
  assert.equal(run().status, 'running');
  f.setTime(start + 601_000);
  f.setLock(true);
  f.watcher.scan();
  assert.equal(run().status, process.platform === 'win32' ? 'running' : 'failed');
  f.setLock(false); // path still exists, but a crashed writer no longer holds it
  f.watcher.scan();
  assert.equal(run().status, 'failed');
  assert.equal(run().finishedAt, start);
  f.append(file, item('AgentMessage', { content: [{ type: 'text', text: 'Still here' }] }));
  f.watcher.scan();
  assert.equal(run().status, 'running');
  f.append(file, event('turn_complete', {}, 602000));
  f.watcher.scan();
  f.setTime(start + 3600000);
  f.setLock(true);
  f.watcher.scan();
  assert.equal(run().status, 'completed');
});

test('closes both directory watches and cancels periodic and pending debounced scans', async t => {
  // Watch an existing directory so this exercises real native FSWatchers without
  // polling or changing anything in the developer\'s Codex home.
  const watch = fs.watch;
  const watchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-test-watch-'));
  const callbacks = [];
  const watchers = [];
  t.mock.method(fs, 'watch', (_, opts, callback) => {
    assert.equal(opts.persistent, false);
    callbacks.push(callback);
    const handle = watch(watchDir, opts, callback);
    watchers.push(handle);
    return handle;
  });
  const f = fixture(t);
  f.watcher.start();
  f.watcher.start();
  assert.equal(watchers.length, 2);
  assert.equal(f.watcher.timer.hasRef(), false);
  callbacks[0]();
  assert.equal(f.watcher.debounce.hasRef(), false);
  const closed = watchers.map(handle => once(handle, 'close'));
  f.watcher.close();
  f.watcher.close();
  await Promise.all(closed);
  f.watcher.start();
  f.watcher.scan();
  callbacks[0]();
  assert.equal(f.watcher.timer, null);
  assert.equal(f.watcher.debounce, null);
  assert.equal(watchers.length, 2);
});

test('idle scans back off after 30 seconds and immediately wake for a client or directory change', t => {
  const callbacks = [];
  t.mock.method(fs, 'watch', (_, options, callback) => {
    callbacks.push(callback);
    return Object.assign(new EventEmitter(), { close() {} });
  });
  const f = fixture(t);
  f.watcher.start();
  assert.equal(f.watcher.scanInterval, 1000);
  f.setTime(start + 30_001);
  f.watcher.scan();
  assert.equal(f.watcher.scanInterval, 15_000);
  f.watcher.markClientActive();
  assert.equal(f.watcher.scanInterval, 1000);
  f.setTime(start + 61_000);
  f.watcher.scan();
  assert.equal(f.watcher.scanInterval, 15_000);
  callbacks[0]();
  assert.equal(f.watcher.scanInterval, 1000);
  const file = f.write('work', meta('work') + begin());
  f.setTime(start + 92_000);
  f.watcher.scan();
  assert.equal(f.watcher.scanInterval, 1000);
  f.append(file, event('task_complete'));
  f.watcher.scan();
  assert.equal(f.watcher.scanInterval, 15_000);
});

test('writer probe honors Windows mandatory locks and uses timestamps on advisory-lock systems', t => {
  const f = fixture(t);
  const home = path.dirname(f.watcher.root);
  const id = '11223344-1122-3344-5566-112233445566';
  f.setLock(true);
  assert.equal(writerIsActive(home, id, 'win32'), true);
  assert.equal(writerIsActive(home, id, 'darwin'), false);
  assert.equal(writerIsActive(home, id, 'linux'), false);
  f.setLock(false);
  assert.equal(writerIsActive(home, id, 'win32'), false);
  assert.equal(f.handles.size, 0);
});
