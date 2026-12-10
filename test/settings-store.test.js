'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { SettingsStore, readAvailableModels, resolveModelContextWindow } = require('../src/settings-store');
const { resolveExecutionConfig, startCodexRun } = require('../src/codex-runner');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('catalog normalizes context limits and resolves cache and offline windows', t => {
  const dir = fixture(t);
  const offline = readAvailableModels(dir);
  assert.deepEqual(offline.map(m => [m.contextWindow, m.effectiveContextWindowPercent, m.effectiveContextWindow]), [
    [272000, 95, 258400], [500000, 95, 475000], [500000, 95, 475000], [272000, 95, 258400],
  ]);
  fs.writeFileSync(path.join(dir, 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'large', context_window: 272000, effective_context_window_percent: 95, auto_compact_token_limit: 200000 },
    { slug: 'decimal', context_window: 321, effective_context_window_percent: 90.5,
      auto_compact_token_limit: -10, model_auto_compact_token_limit: 222 },
    { slug: 'default', context_window: 1000, effective_context_window_percent: 101 },
    { slug: 'invalid', context_window: 1.5, auto_compact_token_limit: 2 ** 53 },
  ] }));
  const models = readAvailableModels(dir);
  assert.deepEqual(resolveModelContextWindow('large', models), {
    contextWindow: 272000, effectiveContextWindow: 258400, autoCompactTokenLimit: 200000,
  });
  assert.equal(models[1].effectiveContextWindow, 290);
  assert.equal(models[1].autoCompactTokenLimit, 222);
  assert.equal(models[2].effectiveContextWindowPercent, 95);
  assert.equal(resolveModelContextWindow('invalid', models), null);
  assert.equal(resolveModelContextWindow('unknown', models), null);
});

test('catalog reads the Codex cache in either shape, normalizes supported levels and falls back on invalid data', t => {
  const dir = fixture(t);
  const file = path.join(dir, 'models_cache.json');
  const entries = [
    { slug: ' fixture ', display_name: 'Fixture', description: 'Fast', supported_reasoning_levels: [
      { effort: 'max' }, { effort: 'none' }, 'high', 'extra_high', 'max', null,
    ], service_tiers: [
      { id: 'ultrafast', name: 'Ultrafast', description: 'Lowest latency' },
      { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
      { id: 'flex', description: 'Unknown tier' }, null, { id: 'auto' },
    ], additional_speed_tiers: ['fast', 'standard'] },
    { slug: 'legacy', additional_speed_tiers: ['fast', 'fast'] },
    { slug: 'unknown-efforts' }, { slug: 'fixture' }, { slug: ' ' }, null,
  ];
  const expected = [
    { slug: 'fixture', displayName: 'Fixture', description: 'Fast', efforts: ['high', 'xhigh', 'max'],
      serviceTiers: ['default', 'priority', 'ultrafast'], serviceTierMeta: {
        priority: { name: 'Fast', description: '2x speed, increased usage' },
        ultrafast: { name: 'Ultrafast', description: 'Lowest latency' },
      } },
    { slug: 'legacy', displayName: 'legacy', efforts: [], serviceTiers: ['default', 'priority'] },
    { slug: 'unknown-efforts', displayName: 'unknown-efforts', efforts: [], serviceTiers: ['default'] },
  ];
  const fallback = ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-astra'];
  assert.deepEqual(readAvailableModels(dir).map(model => model.slug), fallback);
  for (const model of readAvailableModels(dir)) {
    assert.deepEqual(model.serviceTiers, model.slug === 'gpt-6.1-terra'
      ? ['default', 'priority'] : ['default', 'priority', 'ultrafast']);
  }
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
  const defaults = { model: 'auto', policyMode: 'enforce', reasoningEffort: 'auto', serviceTier: 'auto', updatedAt: null };
  assert.deepEqual(store.read(), defaults);
  const file = path.join(dir, 'settings.json');
  const rename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file && ++attempts < 3) throw Object.assign(new Error('busy'), { code: 'EPERM' });
    return rename(from, to);
  });
  const saved = store.update({ model: 'vendor/model-v2', reasoningEffort: 'high', serviceTier: 'fast', policyMode: 'cap' });
  assert.equal(attempts, 3);
  assert.ok(saved.updatedAt > 0);
  assert.deepEqual(peer.read(), saved);
  assert.equal(saved.serviceTier, 'priority');
  for (const patch of [{ model: '   ' }, { model: 'a\0b' }, { model: '--flag' }, { model: 42 },
    { model: 'x', serviceTier: 'immediate' }, { serviceTier: false }, { serviceTier: null },
    { model: 'x', reasoningEffort: 'extra_high' }, { policyMode: 'lock' }, { updatedAt: 123 }, null]) {
    assert.throws(() => store.update(patch), TypeError);
    assert.deepEqual(store.read(), saved);
  }
  const changed = peer.update({ reasoningEffort: 'max' });
  assert.deepEqual(store.read(), changed);
  assert.equal(changed.serviceTier, 'priority');
  assert.ok(changed.updatedAt > saved.updatedAt);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), changed);
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
});

test('older settings default to auto and aliases persist as canonical tiers on the next update', t => {
  const dir = fixture(t);
  const file = path.join(dir, 'settings.json');
  const legacy = { model: 'legacy', reasoningEffort: 'high', policyMode: 'default', updatedAt: 42 };
  fs.writeFileSync(file, JSON.stringify(legacy));
  const store = new SettingsStore({ dataDir: dir });
  assert.deepEqual(store.read(), { ...legacy, serviceTier: 'auto' });
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(legacy));
  for (const [input, canonical] of [['standard', 'default'], ['fast', 'priority'], ['ultrafast', 'ultrafast'], ['auto', 'auto']]) {
    store.update({ serviceTier: input });
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(saved, { ...legacy, serviceTier: canonical, updatedAt: saved.updatedAt });
  }
});

test('independent bridge processes merge simultaneous partial updates and all readers observe the committed settings', async t => {
  const dir = fixture(t);
  const store = new SettingsStore({ dataDir: dir });
  const initial = store.update({ reasoningEffort: 'low' });
  const patches = [{ model: 'shared' }, { policyMode: 'cap' }, { reasoningEffort: 'xhigh' }, { serviceTier: 'ultrafast' }];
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
  assert.deepEqual(result, { model: 'shared', policyMode: 'cap', reasoningEffort: 'xhigh', serviceTier: 'ultrafast', updatedAt: result.updatedAt });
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
      model, reasoningEffort: effort, serviceTier: 'default',
      configSource: { modelSource, effortSource, serviceTierSource: 'builtin', ...(rm !== undefined && { requestedModel: rm }),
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

test('policies resolve speed independently from effort and preserve the original requested tier', () => {
  const cases = [
    // Policy, saved setting, Gemini argument, local config, effective tier, source.
    ['enforce', 'fast', 'ultrafast', 'default', 'priority', 'plugin_enforce'],
    ['enforce', 'default', undefined, 'ultrafast', 'default', 'plugin_enforce'],
    ['enforce', 'auto', 'standard', 'priority', 'default', 'explicit'],
    ['enforce', 'auto', 'auto', 'priority', 'priority', 'local_config'],
    ['enforce', 'auto', 'auto', undefined, 'default', 'builtin'],
    ['cap', 'fast', 'ultrafast', 'default', 'priority', 'plugin_cap'],
    ['cap', 'default', 'auto', 'ultrafast', 'default', 'plugin_cap'],
    ['cap', 'priority', 'standard', 'ultrafast', 'default', 'explicit'],
    ['cap', 'priority', 'fast', undefined, 'priority', 'explicit'],
    ['cap', 'auto', undefined, 'ultrafast', 'ultrafast', 'local_config'],
    ['cap', 'ultrafast', undefined, undefined, 'default', 'builtin'],
    ['default', 'priority', 'standard', 'ultrafast', 'default', 'explicit'],
    ['default', 'ultrafast', 'auto', 'priority', 'ultrafast', 'plugin_default'],
    ['default', 'priority', undefined, undefined, 'priority', 'plugin_default'],
    ['default', 'auto', undefined, 'fast', 'priority', 'local_config'],
    ['default', 'auto', 'auto', undefined, 'default', 'builtin'],
  ];
  for (const [policyMode, setting, requestedServiceTier, localTier, expected, source] of cases) {
    const result = resolveExecutionConfig({ requestedServiceTier, env: {}, settings: { policyMode, serviceTier: setting },
      localConfig: { serviceTier: localTier, reasoningEffort: 'low' } });
    assert.equal(result.serviceTier, expected);
    assert.equal(result.configSource.serviceTierSource, source);
    assert.equal(result.configSource.requestedServiceTier, requestedServiceTier);
    assert.equal(Object.hasOwn(result.configSource, 'requestedServiceTier'), requestedServiceTier !== undefined);
    assert.equal(result.reasoningEffort, 'low');
  }
});

test('speed aligns to the resolved model after applying plugin policy and respects a hard cap', () => {
  const inputs = { requestedModel: 'quick', requestedServiceTier: 'ultrafast', env: {}, availableModels: [
    { slug: 'quick', serviceTiers: ['default', 'priority', 'ultrafast'] },
    { slug: 'regular', serviceTiers: ['default', 'priority'] },
    { slug: 'standard-only', serviceTiers: ['default'] },
  ] };
  const model = 'regular';
  for (const policyMode of ['enforce', 'cap', 'default']) {
    const result = resolveExecutionConfig({ ...inputs, requestedModel: model, settings: { policyMode, serviceTier: 'auto' } });
    assert.equal(result.serviceTier, 'priority');
    assert.equal(result.configSource.serviceTierClampedFrom, 'ultrafast');
    assert.equal(result.configSource.serviceTierSource, 'explicit');
  }
  const cap = resolveExecutionConfig({ ...inputs, settings: { model: 'standard-only', policyMode: 'cap', serviceTier: 'priority' } });
  assert.equal(cap.model, 'standard-only');
  assert.equal(cap.serviceTier, 'default');
  assert.equal(cap.configSource.serviceTierSource, 'plugin_cap');
  assert.equal(cap.configSource.serviceTierClampedFrom, 'priority');
  const custom = resolveExecutionConfig({ ...inputs, requestedModel: 'unlisted' });
  assert.equal(custom.serviceTier, 'ultrafast');
  assert.equal(custom.configSource.serviceTierClampedFrom, undefined);
  // Normalized Codex catalogs always have default. Injected catalogs may be incomplete.
  const incompatible = resolveExecutionConfig({ ...inputs, settings: { policyMode: 'cap', serviceTier: 'default' },
    availableModels: [{ slug: 'quick', serviceTiers: ['priority'] }] });
  assert.match(incompatible.configError, /quick.*service tier at or below default/);
  assert.equal(incompatible.configErrorCode, 'UNSUPPORTED_SERVICE_TIER');
  for (const policyMode of ['enforce', 'default', 'cap']) {
    const standard = resolveExecutionConfig({ ...inputs, requestedServiceTier: 'standard',
      settings: { policyMode, serviceTier: policyMode === 'cap' ? 'ultrafast' : 'auto' },
      availableModels: [{ slug: 'quick', serviceTiers: ['priority', 'ultrafast'] }] });
    assert.equal(standard.serviceTier, 'default');
    assert.match(standard.configError, /quick.*service tier at or below default/);
  }
});
