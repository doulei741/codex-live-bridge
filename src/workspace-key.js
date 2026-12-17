'use strict';

// Keep identity independent of the host OS. The browser also groups paths
// from other systems, including drive roots and UNC shares.
function normalizeWorkspacePath(cwd = '') {
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(cwd);
  const path = windows ? cwd.replace(/\\/g, '/') : cwd;
  const root = path.match(/^(?:[a-z]:\/|\/\/[^/]+\/[^/]+\/?|\/)/i)?.[0] || '';
  const segments = [];
  for (const part of path.slice(root.length).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && segments.length && segments.at(-1) !== '..') segments.pop();
    else if (part !== '..' || !root) segments.push(part);
  }
  const normalized = root.replace(/\/?$/, root ? '/' : '') + segments.join('/');
  const key = windows ? normalized.toLowerCase() : normalized;
  const name = normalized.split('/').filter(Boolean).at(-1) || normalized || '未知工作区';
  return { key, name, normalized };
}

function conversationScopeKey({ cwd, workspaceKey, conversationId, threadId } = {}) {
  const key = workspaceKey || (cwd && normalizeWorkspacePath(cwd).key);
  const id = conversationId?.trim();
  if (key && id) return 'conv:' + key + '::' + id;
  return threadId?.trim() ? 'thread:' + threadId.trim() : null;
}

function orderTurns(group) {
  // The store lists newest-first. A restored directory can have arbitrary
  // order for runs created in one millisecond, so use explicit lineage on ties.
  group.reverse().sort((a, b) => a.startedAt - b.startedAt);
  if (!group.some((run, i) => i > 0 && run.startedAt === group[i - 1].startedAt)) return group;
  const origins = new Map();
  for (const run of group) {
    if (run.threadId && run.threadId !== run.resumedFromThreadId && !origins.has(run.threadId)) {
      origins.set(run.threadId, run);
    }
  }
  const visited = new Set();
  const turns = [];
  function append(run) {
    if (visited.has(run)) return;
    visited.add(run);
    const parent = origins.get(run.resumedFromThreadId);
    if (parent && parent.startedAt === run.startedAt) append(parent);
    turns.push(run);
  }
  group.forEach(append);
  return turns;
}

// Fold both kinds of identity into connected components. A late thread.started
// event can join two groups, even when the snapshot arrives newest-first.
function groupThreadTurns(runs) {
  const parent = runs.map((_, i) => i);
  const owners = new Map();
  function root(i) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  function link(key, index) {
    if (owners.has(key)) parent[root(index)] = root(owners.get(key));
    else owners.set(key, index);
  }
  for (const [i, run] of runs.entries()) {
    const conversation = run.conversationId?.trim();
    if (conversation) link(JSON.stringify([run.workspaceKey || normalizeWorkspacePath(run.cwd).key, conversation]), i);
    for (const value of [run.threadId, run.resumedFromThreadId]) {
      if (value?.trim()) link('thread:' + value.trim(), i);
    }
  }
  const groups = new Map();
  for (const [i, run] of runs.entries()) {
    const key = root(i);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }
  return [...groups.values()].map(orderTurns);
}

function threadRunIds(runs, selectedRunId) {
  if (!selectedRunId) return [];
  const turns = groupThreadTurns(runs).find(group => group.some(run => run.runId === selectedRunId));
  return turns ? turns.map(run => run.runId) : [];
}

module.exports = { normalizeWorkspacePath, conversationScopeKey, groupThreadTurns, threadRunIds };
