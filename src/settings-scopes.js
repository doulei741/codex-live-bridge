'use strict';

const { normalizeWorkspacePath, conversationScopeKey } = require('./workspace-key');

const FIELDS = Object.freeze(['model', 'reasoningEffort', 'serviceTier', 'policyMode']);
const DEFAULTS = Object.freeze({ model: 'auto', reasoningEffort: 'auto', serviceTier: 'auto', policyMode: 'enforce', updatedAt: null });
const MAX_OVERRIDES = 200;

function resolveScopes(all, { cwd, workspaceKey, conversationId, threadId } = {}) {
  workspaceKey ||= cwd ? normalizeWorkspacePath(cwd).key : '';
  const workspaceOverride = workspaceKey && Object.hasOwn(all.workspaces, workspaceKey) ? all.workspaces[workspaceKey] : null;
  let conversationKey = conversationScopeKey({ workspaceKey, conversationId, threadId });
  const alias = conversationScopeKey({ threadId });
  if (!all.conversations[conversationKey] && alias && all.conversations[alias]) conversationKey = alias;
  const conversationOverride = conversationKey && all.conversations[conversationKey] || null;

  function parentFor(scope) {
    if (scope === 'global') return null;
    const parent = {};
    for (const field of FIELDS) {
      parent[field] = scope === 'conversation' && workspaceOverride?.[field] !== undefined
        ? { value: workspaceOverride[field], from: 'workspace' }
        : { value: all.global[field], from: 'global' };
    }
    return parent;
  }

  const parent = parentFor('conversation');
  const fieldScopes = {};
  const effectiveSettings = { updatedAt: all.updatedAt };
  for (const field of FIELDS) {
    effectiveSettings[field] = conversationOverride?.[field] ?? parent[field].value;
    fieldScopes[field] = conversationOverride?.[field] !== undefined ? 'conversation' : parent[field].from;
  }
  const activeScope = conversationOverride ? 'conversation' : workspaceOverride ? 'workspace' : 'global';
  return { all, workspaceKey, conversationKey, workspaceOverride, conversationOverride,
    effectiveSettings, fieldScopes, activeScope, parentFor };
}

function prune(entries) {
  const keys = Object.keys(entries);
  if (keys.length <= MAX_OVERRIDES) return;
  keys.sort((a, b) => (entries[a].updatedAt ?? 0) - (entries[b].updatedAt ?? 0));
  for (const key of keys.slice(0, -MAX_OVERRIDES)) delete entries[key];
}

// The disk store validates before calling this. The demo supplies the same
// canonical values directly from the controls.
function applyScopeUpdate(all, { scope = 'global', key, aliasThreadKey, metadata, patch = {}, reset = false }) {
  const updatedAt = Math.max(Date.now(), (all.updatedAt ?? 0) + 1);
  if (!Number.isSafeInteger(updatedAt)) throw new TypeError('Invalid settings timestamp');
  const global = { ...all.global, updatedAt };
  const workspaces = { ...all.workspaces };
  const conversations = { ...all.conversations };
  if (scope === 'global') {
    Object.assign(global, reset ? DEFAULTS : patch, { updatedAt });
  } else {
    const entries = scope === 'workspace' ? workspaces : conversations;
    let previous = Object.hasOwn(entries, key) ? entries[key] : null;
    if (scope === 'conversation' && key.startsWith('conv:') && aliasThreadKey) {
      // Promote a thread-only override without losing untouched fields.
      previous ??= conversations[aliasThreadKey];
      delete conversations[aliasThreadKey];
    }
    const entry = { ...previous, ...metadata, updatedAt };
    for (const [field, value] of Object.entries(patch)) {
      if (value === 'inherit' || value === null) delete entry[field];
      else entry[field] = value;
    }
    if (reset || !FIELDS.some(field => Object.hasOwn(entry, field))) delete entries[key];
    else entries[key] = entry;
  }
  prune(workspaces);
  prune(conversations);
  return { global, workspaces, conversations, updatedAt };
}

module.exports = { FIELDS, DEFAULTS, resolveScopes, applyScopeUpdate };
