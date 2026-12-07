'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { SettingsStore, readAvailableModels } = require('../src/settings-store');
const { resolveExecutionConfig, startCodexRun } = require('../src/codex-runner');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('catalog reads the Codex cache in either shape, normalizes supported levels and falls back on invalid data', t => {
  const dir = fixture(t);
  const file = path.join(dir, 'models_cache.json');
  const entries = [
    { slug: ' fixture ', display_name: 'Fixture', description: 'Fast', supported_reasoning_levels: [
      { effort: 'max' }, { effort: 'none' }, 'high', 'extra_high', 'max', null,
    ] },
    { slug: 'unknown-efforts' }, { slug: 'fixture' }, { slug: ' ' }, null,
  ];
  const expected = [
    { slug: 'fixture', displayName: 'Fixture', description: 'Fast', efforts: ['high', 'xhigh', 'max'] },
    { slug: 'unknown-efforts', displayName: 'unknown-efforts', efforts: [] },
  ];
  const fallback = ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-astra'];
  assert.deepEqual(readAvailableModels(dir).map(model => model.slug), fallback);
  for (const data of [entries, { models: entries }]) {
    fs.writeFileSync(file, JSON.stringify(data));
    assert.deepEqual(readAvailableModels(dir), expected);
    const read = t.mock.method(fs, 'readFileSync');
    assert.deepEqual(readAvailableModels(dir), expected);
    assert.equal(read.mock.callCount(), 0);
    read.mock.restore();
  }
  for (const data of ['null', 'broken', '{"models":[]}']) {
    fs.writeFileSync(file, data);
    assert.deepEqual(readAvailableModels(dir).map(model => model.slug), fallback);
  }
});

test('settings reject invalid partial patches atomically and retry transient Windows rename locks', t => {
  const dir = fixture(t);
  const store = new SettingsStore({ dataDir: dir });
  const peer = new SettingsStore({ dataDir: dir });
  const defaults = { model: 'auto', policyMode: 'enforce', reasoningEffort: 'auto', updatedAt: null };
  assert.deepEqual(store.read(), defaults);
  const file = path.join(dir, 'settings.json');
  const rename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file && ++attempts < 3) throw Object.assign(new Error('busy'), { code: 'EPERM' });
    return rename(from, to);
  });
  const saved = store.update({ model: 'vendor/model-v2', reasoningEffort: 'high', policyMode: 'cap' });
  assert.equal(attempts, 3);
  assert.ok(saved.updatedAt > 0);
  assert.deepEqual(peer.read(), saved);
  for (const patch of [{ model: '   ' }, { model: 'a\0b' }, { model: '--flag' }, { model: 42 },
    { model: 'x', reasoningEffort: 'extra_high' }, { policyMode: 'lock' }, { updatedAt: 123 }, null]) {
    assert.throws(() => store.update(patch), TypeError);
    assert.deepEqual(store.read(), saved);
  }
  const changed = peer.update({ reasoningEffort: 'max' });
  assert.deepEqual(store.read(), changed);
  assert.ok(changed.updatedAt > saved.updatedAt);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), changed);
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
});

test('independent bridge processes merge simultaneous partial updates and all readers observe the committed settings', async t => {
  const dir = fixture(t);
  const store = new SettingsStore({ dataDir: dir });
  const initial = store.update({ reasoningEffort: 'low' });
  const patches = [{ model: 'shared' }, { policyMode: 'cap' }, { reasoningEffort: 'xhigh' }];
  const source = `
    const { SettingsStore } = require(process.argv[1]);
    const fs = require('node:fs');
    const nativeRename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to.endsWith('settings.json')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      nativeRename(from, to);
    };
    process.once('message', patch => {
      new SettingsStore({ dataDir: process.argv[2] }).update(patch);
      process.disconnect();
    });
    process.send('ready');
  `;
  const workers = patches.map(() => spawn(process.execPath, [
    '-e', source, require.resolve('../src/settings-store'), dir,
  ], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true }));
  t.after(() => workers.forEach(child => { if (child.exitCode == null) child.kill(); }));
  const ended = workers.map(child => once(child, 'exit'));
  await Promise.all(workers.map((child, i) => Promise.race([
    once(child, 'message'),
    ended[i].then(() => { throw new Error('Child exited before ready'); }),
  ])));
  workers.forEach((child, i) => child.send(patches[i]));
  for (const [code] of await Promise.all(ended)) assert.equal(code, 0);
  const result = store.read();
  assert.ok(result.updatedAt > initial.updatedAt);
  assert.deepEqual(result, { model: 'shared', policyMode: 'cap', reasoningEffort: 'xhigh', updatedAt: result.updatedAt });
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
});

test('failed publication preserves the previous settings, releases the lock and allows a retry', t => {
  const dir = fixture(t);
  const store = new SettingsStore({ dataDir: dir });
  const peer = new SettingsStore({ dataDir: dir });
  const saved = store.update({ policyMode: 'cap', reasoningEffort: 'high' });
  const rename = fs.renameSync;
  const locked = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'settings.json') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return rename(from, to);
  });
  assert.throws(() => store.update({ policyMode: 'default' }), { code: 'EBUSY' });
  assert.deepEqual(peer.read(), saved);
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  locked.mock.restore();
  const updated = peer.update({ model: 'new' });
  assert.deepEqual(store.read(), updated);
  assert.equal(updated.policyMode, 'cap');
});

test('a crashed settings writer leaves a recoverable lock', t => {
  const dir = fixture(t);
  const lock = path.join(dir, 'settings.json.lock');
  const owner = 12345;
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, owner + '-00000000-0000-4000-a000-000000000000'), '');
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, owner);
    assert.equal(signal, 0);
    throw Object.assign(new Error('dead'), { code: 'ESRCH' });
  });
  assert.equal(new SettingsStore({ dataDir: dir }).update({ reasoningEffort: 'high' }).reasoningEffort, 'high');
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
});

test('settings reads retry transient sharing violations and reject broken or unreadable policy files', t => {
  const dir = fixture(t);
  const store = new SettingsStore({ dataDir: dir });
  const peer = new SettingsStore({ dataDir: dir });
  const saved = store.update({ model: 'locked' });
  const file = path.join(dir, 'settings.json');
  const read = fs.readFileSync;
  let attempts = 0;
  const lock = t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === file && ++attempts < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return read(name, ...args);
  });
  assert.deepEqual(peer.read(), saved);
  assert.equal(attempts, 3);
  lock.mock.mockImplementation(() => { throw Object.assign(new Error('access denied'), { code: 'EACCES' }); });
  assert.throws(() => new SettingsStore({ dataDir: dir }).read(), { code: 'SETTINGS_UNREADABLE' });
  lock.mock.restore();
  for (const contents of ['{', 'null', '[]', '5', '{"model":42}', '{"updatedAt":false}', '{"reasoningEffort":"invalid"}']) {
    fs.writeFileSync(file + '.new', contents);
    fs.renameSync(file + '.new', file);
    assert.throws(() => peer.read(), { code: 'SETTINGS_UNREADABLE' });
    assert.throws(() => peer.update({ policyMode: 'enforce' }), { code: 'SETTINGS_UNREADABLE' });
    assert.equal(fs.readFileSync(file, 'utf8'), contents);
  }
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.deepEqual(peer.read(), saved);
});

test('policy resolution follows precedence for each field independently and records its source', () => {
  const localConfig = { model: 'local', reasoningEffort: 'low' };
  const env = { max_effort: 'max' };
  const sources = (mode, model, effort, requestedModel, requestedEffort) => resolveExecutionConfig({
    requestedModel, requestedEffort, mode: 'review', env, localConfig,
    settings: { model, reasoningEffort: effort, policyMode: mode },
  });
  const cases = [
    ['enforce', 'plugin', 'xhigh', 'explicit', 'low', 'plugin', 'xhigh', 'plugin_enforce', 'plugin_enforce'],
    ['enforce', 'auto', 'auto', 'explicit', 'extra_high', 'explicit', 'xhigh', 'explicit', 'explicit'],
    ['enforce', 'auto', 'auto', 'auto', 'auto', 'local', 'max', 'local_config', 'env'],
    ['cap', 'plugin', 'medium', 'explicit', 'ultra', 'plugin', 'medium', 'plugin_enforce', 'plugin_cap'],
    ['cap', 'auto', 'medium', 'explicit', 'low', 'explicit', 'low', 'explicit', 'explicit'],
    ['cap', 'auto', 'medium', 'explicit', 'medium', 'explicit', 'medium', 'explicit', 'explicit'],
    ['cap', 'auto', 'auto', 'auto', undefined, 'local', 'max', 'local_config', 'env'],
    ['default', 'plugin', 'high', 'explicit', 'low', 'explicit', 'low', 'explicit', 'explicit'],
    ['default', 'plugin', 'high', 'auto', 'auto', 'plugin', 'high', 'plugin_default', 'plugin_default'],
    ['default', 'plugin', 'auto', undefined, undefined, 'plugin', 'max', 'plugin_default', 'env'],
  ];
  for (const [policy, pm, pe, rm, re, model, effort, modelSource, effortSource] of cases) {
    assert.deepEqual(sources(policy, pm, pe, rm, re), {
      model, reasoningEffort: effort,
      configSource: { modelSource, effortSource, ...(rm !== undefined && { requestedModel: rm }),
        ...(re !== undefined && { requestedEffort: re }) },
    });
  }
  for (const [mode, expected] of [['review', 'high'], ['exec', 'medium']]) {
    assert.equal(resolveExecutionConfig({ env: {}, mode }).reasoningEffort, expected);
    assert.equal(resolveExecutionConfig({ env: {}, mode }).model, 'gpt-6.2-sol');
    assert.equal(resolveExecutionConfig({ env: {}, mode, localConfig }).reasoningEffort, 'low');
  }
});

test('model capabilities refine the policy result and impossible hard caps prevent dispatch', () => {
  const inputs = { requestedEffort: 'ultra', requestedModel: 'custom', env: {},
    availableModels: [{ slug: 'custom', efforts: ['max', 'medium'] }] };
  const resolved = resolveExecutionConfig(inputs);
  assert.equal(resolved.reasoningEffort, 'max');
  assert.equal(resolved.configSource.capabilityClampedFrom, 'ultra');
  const soft = resolveExecutionConfig({ ...inputs, requestedEffort: 'low' });
  assert.equal(soft.reasoningEffort, 'medium');
  const settings = { reasoningEffort: 'low', policyMode: 'cap' };
  assert.match(resolveExecutionConfig({ ...inputs, settings }).configError, /at or below low/);
  assert.throws(() => startCodexRun({
    model: 'custom', reasoningEffort: 'ultra', availableModels: inputs.availableModels, localConfig: {}, settings,
  }), /at or below low/);
  for (const availableModels of [[], [{ slug: 'custom', efforts: [] }]]) {
    assert.equal(resolveExecutionConfig({ ...inputs, availableModels }).reasoningEffort, 'ultra');
  }
});
