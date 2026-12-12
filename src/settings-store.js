'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { publishSnapshot, retryFileLock, FILE_LOCK_ERRORS } = require('./atomic-json');
const { FIELDS, DEFAULTS, resolveScopes, applyScopeUpdate } = require('./settings-scopes');
const { normalizeWorkspacePath, conversationScopeKey } = require('./workspace-key');

const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const SERVICE_TIERS = Object.freeze(['default', 'priority', 'ultrafast']);
const SERVICE_TIER_CHOICES = Object.freeze(['auto', 'default', 'standard', 'priority', 'fast', 'ultrafast']);
const POLICY_MODES = Object.freeze(['enforce', 'cap', 'default']);
const fallbackModels = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-astra']
  .map(slug => ({ slug, displayName: slug, efforts: EFFORTS,
    ...contextMetadata({ context_window: slug.endsWith('-astra') ? 272000 : 500000 }),
    serviceTiers: slug === 'gpt-6.1-terra' ? ['default', 'priority'] : SERVICE_TIERS }));
let modelCache;
const sleep = new Int32Array(new SharedArrayBuffer(4));

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function contextMetadata(entry) {
  const contextWindow = entry.context_window;
  const percent = entry.effective_context_window_percent;
  const effectiveContextWindowPercent = Number.isFinite(percent) && percent >= 1 && percent <= 100 ? percent : 95;
  const autoCompactTokenLimit = [entry.auto_compact_token_limit, entry.model_auto_compact_token_limit].find(positiveInteger);
  return {
    ...(positiveInteger(contextWindow) && { contextWindow, effectiveContextWindowPercent,
      effectiveContextWindow: Math.floor(contextWindow * effectiveContextWindowPercent / 100) }),
    ...(autoCompactTokenLimit && { autoCompactTokenLimit }),
  };
}

function resolveModelContextWindow(modelSlug, availableModels = readAvailableModels()) {
  const entry = availableModels.find(model => model.slug === modelSlug);
  const fallback = fallbackModels.find(model => model.slug === modelSlug);
  const model = positiveInteger(entry?.contextWindow) ? entry : fallback;
  if (!model) return null;
  return { contextWindow: model.contextWindow, effectiveContextWindow: model.effectiveContextWindow ??
    Math.floor(model.contextWindow * (model.effectiveContextWindowPercent ?? 95) / 100),
    autoCompactTokenLimit: entry?.autoCompactTokenLimit ?? model.autoCompactTokenLimit };
}

function normalizeServiceTier(value) {
  if (value === 'standard') return 'default';
  if (value === 'fast') return 'priority';
  if (value === 'auto' || SERVICE_TIERS.includes(value)) return value;
}

function modelTiers(entry) {
  const supported = new Set(['default']);
  const serviceTierMeta = {};
  for (const list of [entry.additional_speed_tiers, entry.service_tiers]) {
    if (!Array.isArray(list)) continue;
    for (const tier of list) {
      const id = normalizeServiceTier(typeof tier === 'string' ? tier : tier?.id);
      if (!id || id === 'auto') continue;
      supported.add(id);
      const name = typeof tier.name === 'string' && tier.name.trim();
      const description = typeof tier.description === 'string' && tier.description.trim();
      if (name || description) {
        serviceTierMeta[id] = { ...serviceTierMeta[id], ...(name && { name }), ...(description && { description }) };
      }
    }
  }
  return { serviceTiers: SERVICE_TIERS.filter(id => supported.has(id)),
    ...(Object.keys(serviceTierMeta).length && { serviceTierMeta }) };
}

function fileStamp(file) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return [stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join(':');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function readAvailableModels(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  const file = path.join(codexHome, 'models_cache.json');
  try {
    const stamp = fileStamp(file);
    if (!stamp) return fallbackModels;
    if (modelCache?.file === file && modelCache.stamp === stamp) return modelCache.models;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = Array.isArray(data) ? data : data?.models;
    const models = new Map();
    for (const entry of Array.isArray(entries) ? entries : []) {
      const slug = typeof entry?.slug === 'string' && entry.slug.trim();
      if (!slug || models.has(slug)) continue;
      const levels = entry.supported_reasoning_levels ?? entry.efforts;
      const supported = Array.isArray(levels)
        ? levels.map(level => typeof level === 'string' ? level : level?.effort)
        : [];
      const displayName = entry.display_name || entry.displayName;
      models.set(slug, {
        slug, displayName: typeof displayName === 'string' && displayName.trim() || slug,
        efforts: EFFORTS.filter(effort => supported.includes(effort) || (effort === 'xhigh' && supported.includes('extra_high'))),
        ...modelTiers(entry),
        ...contextMetadata(entry),
        ...(typeof entry.description === 'string' && entry.description ? { description: entry.description } : {}),
      });
    }
    modelCache = { file, stamp, models: models.size ? [...models.values()] : fallbackModels };
    return modelCache.models;
  } catch {
    return fallbackModels;
  }
}

function assertObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid settings');
}

function validatePatch(patch, allowInherit = false) {
  assertObject(patch);
  const valid = {};
  for (const [name, value] of Object.entries(patch)) {
    if (allowInherit && FIELDS.includes(name) && (value === null || value === 'inherit')) {
      valid[name] = 'inherit';
    } else if (name === 'model' && typeof value === 'string' && value.trim() !== 'inherit'
        && /^[a-zA-Z0-9][a-zA-Z0-9_./:+-]*$/.test(value.trim())) {
      valid.model = value.trim();
    } else if (name === 'reasoningEffort' && (value === 'auto' || EFFORTS.includes(value))) {
      valid.reasoningEffort = value;
    } else if (name === 'serviceTier' && normalizeServiceTier(value)) {
      valid.serviceTier = normalizeServiceTier(value);
    } else if (name === 'policyMode' && POLICY_MODES.includes(value)) {
      valid.policyMode = value;
    } else {
      throw new TypeError(`Invalid setting: ${name}`);
    }
  }
  return valid;
}

function validateKey(scope, key) {
  if (typeof key !== 'string' || !key.trim() || key === '__proto__' || key.includes('\0')
      || (scope === 'conversation' && !/^(?:thread:\S.*|conv:.+::\S.*)$/s.test(key))) {
    throw new TypeError('Invalid ' + scope + ' key');
  }
}

function validateMetadata(scope, metadata) {
  assertObject(metadata);
  const extra = scope === 'workspace' ? 'cwd' : 'workspaceKey';
  for (const [field, value] of Object.entries(metadata)) {
    if ((field !== 'label' && field !== extra) || typeof value !== 'string') {
      throw new TypeError('Invalid ' + scope + ' metadata: ' + field);
    }
  }
}

function validateTimestamp(value) {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0)) throw new TypeError('Invalid timestamp');
}

function readOverrides(scope, entries = {}) {
  assertObject(entries);
  const result = {};
  for (const [key, entry] of Object.entries(entries)) {
    validateKey(scope, key);
    assertObject(entry);
    const { updatedAt = null, ...metadata } = entry;
    validateTimestamp(updatedAt);
    const patch = {};
    for (const field of FIELDS) {
      if (Object.hasOwn(metadata, field)) {
        patch[field] = metadata[field];
        delete metadata[field];
      }
    }
    validateMetadata(scope, metadata);
    if (Object.keys(patch).length) result[key] = { ...validatePatch(patch), ...metadata, updatedAt };
  }
  return result;
}

function parseSettings(saved = {}) {
  assertObject(saved);
  const { updatedAt = null, workspaces, conversations, ...fields } = saved;
  validateTimestamp(updatedAt);
  return {
    global: { ...DEFAULTS, ...validatePatch(fields), updatedAt }, updatedAt,
    workspaces: readOverrides('workspace', workspaces),
    conversations: readOverrides('conversation', conversations),
  };
}

function serializeSettings({ global, workspaces, conversations }) {
  // An installation using only global defaults retains the original flat format.
  return JSON.stringify(Object.keys(workspaces).length || Object.keys(conversations).length
    ? { ...global, workspaces, conversations } : global);
}

// Publishing a populated directory makes acquisition exclusive on both POSIX and Windows.
// Its unique marker identifies the owning process even if it dies during the update.
function releaseLock(dir, marker) {
  if (marker) {
    try { fs.unlinkSync(path.join(dir, marker)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  try { fs.rmdirSync(dir); } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

function withWriteLock(file, write, busyMessage = 'Codex Live settings are busy. Please retry.') {
  const lock = file + '.lock';
  const marker = `${process.pid}-${randomUUID()}`;
  const staging = lock + '.' + marker;
  fs.mkdirSync(staging, { mode: 0o700 });
  let owned = staging;
  try {
    fs.writeFileSync(path.join(staging, marker), '', { flag: 'wx', mode: 0o600 });
    const deadline = Date.now() + 750;
    for (;;) {
      try {
        fs.renameSync(staging, lock);
        owned = lock;
        break;
      } catch (error) {
        if (!FILE_LOCK_ERRORS.has(error.code) && !['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        if (Date.now() >= deadline) throw new Error(busyMessage);
      }
      let owner;
      try { [owner] = fs.readdirSync(lock); } catch (error) {
        if (error.code === 'ENOENT') continue;
        // On Windows the outgoing owner can already have marked the
        // directory for removal while another process is inspecting it.
        if (FILE_LOCK_ERRORS.has(error.code)) {
          Atomics.wait(sleep, 0, 0, 8);
          continue;
        }
        throw error;
      }
      if (!owner) {
        releaseLock(lock); // An owner exited between unlink and rmdir.
      } else if (/^\d+-[a-f\d-]{36}$/.test(owner)) {
        try { process.kill(Number(owner.split('-')[0]), 0); } catch (error) {
          if (error.code === 'ESRCH') releaseLock(lock, owner);
        }
      }
      Atomics.wait(sleep, 0, 0, 8);
    }
    return write();
  } finally {
    releaseLock(owned, marker);
  }
}

class SettingsStore {
  constructor({ dataDir } = {}) {
    this.file = dataDir && path.join(dataDir, 'settings.json');
    this.settings = parseSettings();
  }

  snapshot() {
    if (!this.file) return this.settings;
    try {
      const stamp = retryFileLock(() => fileStamp(this.file));
      if (!stamp) this.settings = parseSettings();
      else if (stamp !== this.stamp) {
        const contents = retryFileLock(() => fs.readFileSync(this.file, 'utf8'));
        this.settings = parseSettings(JSON.parse(contents));
      }
      this.stamp = stamp;
    } catch (cause) {
      const error = new Error(`Cannot read Codex Live settings in ${this.file}: ${cause.message}`, { cause });
      error.code = 'SETTINGS_UNREADABLE';
      throw error;
    }
    return this.settings;
  }

  read() {
    return { ...this.snapshot().global };
  }

  readAll() {
    return structuredClone(this.snapshot());
  }

  resolveForTarget(target) {
    return resolveScopes(this.readAll(), target);
  }

  update(fields) {
    assertObject(fields);
    return this.updateScope({ patch: fields });
  }

  updateScope({ scope = 'global', key, patch = {}, reset = false, metadata = {}, aliasThreadKey }) {
    if (!['global', 'workspace', 'conversation'].includes(scope)) throw new TypeError('Invalid settings scope');
    if (typeof reset !== 'boolean') throw new TypeError('Invalid settings reset');
    if (scope !== 'global') {
      validateKey(scope, key);
      validateMetadata(scope, metadata);
      if (aliasThreadKey != null && (scope !== 'conversation' || typeof aliasThreadKey !== 'string'
          || !aliasThreadKey.startsWith('thread:') || !aliasThreadKey.slice(7).trim())) {
        throw new TypeError('Invalid thread alias');
      }
    }
    const fields = validatePatch(patch, scope !== 'global');
    if (!reset && scope === 'global' && !Object.keys(fields).length) return this.read();
    const merge = () => applyScopeUpdate(this.snapshot(), { scope, key, patch: fields, reset, metadata, aliasThreadKey });
    if (!this.file) {
      this.settings = merge();
      return this.read();
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    return withWriteLock(this.file, () => {
      const next = merge();
      const pending = this.file + '.' + randomUUID() + '.tmp';
      const fd = fs.openSync(pending, 'wx', 0o600);
      try {
        try { fs.writeFileSync(fd, serializeSettings(next)); } finally { fs.closeSync(fd); }
        publishSnapshot(pending, this.file);
      } catch (error) {
        fs.unlinkSync(pending);
        throw error;
      }
      this.settings = next;
      this.stamp = fileStamp(this.file);
      return { ...next.global };
    });
  }
}

module.exports = {
  SettingsStore, readAvailableModels, EFFORTS, POLICY_MODES, SERVICE_TIERS, SERVICE_TIER_CHOICES, normalizeServiceTier,
  withWriteLock, fileStamp, resolveModelContextWindow, normalizeWorkspacePath, conversationScopeKey,
};
