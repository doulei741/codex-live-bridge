'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readLocalCodexConfig, startCodexRun, resolveCodexBinary, terminateChild } = require('../src/codex-runner');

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
