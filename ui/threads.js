'use strict';

function workspacePath(cwd = '') {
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
  return { key, name };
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
function groupThreads(runs) {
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
    if (conversation) link(JSON.stringify([workspacePath(run.cwd).key, conversation]), i);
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
  const threads = [];
  for (const group of groups.values()) {
    const turns = orderTurns(group);
    const latest = turns.at(-1);
    const activeRuns = turns.filter(run => run.status === 'running');
    const active = activeRuns.at(-1) || null;
    const cwd = (active || latest).cwd || '';
    const workspace = workspacePath(cwd);
    const titled = turns.findLast(run => run.conversationTitle?.trim());
    threads.push({
      id: turns[0].runId, title: titled?.conversationTitle.trim() || turns[0].title || 'Codex',
      cwd, workspaceKey: workspace.key, workspaceName: workspace.name, turns, latest, activeRuns, active,
      external: turns.every(run => run.externalReadOnly || run.source === 'external'),
    });
  }
  return threads.sort((a, b) => Number(!!b.active) - Number(!!a.active)
    || b.latest.startedAt - a.latest.startedAt || a.id.localeCompare(b.id));
}

function contextTarget(thread) {
  const primary = thread.active || thread.latest;
  // One Gemini conversation can include multiple independent Codex sessions.
  // The meter on a live card belongs to its active session.
  const threadId = primary.ephemeral ? null : primary.threadId || (primary.status === 'running' && primary.resumedFromThreadId) || null;
  if (!threadId) return { run: primary, threadId: null, context: primary.context ?? null };
  const matches = r => r.threadId === threadId && !r.ephemeral;
  const run = thread.turns.findLast(matches) || primary;
  // A successful compaction invalidates all preceding samples, even when
  // the app-server did not publish the post-compaction count.
  const sample = thread.turns.findLast(r => matches(r) && (r.context || (r.mode === 'compact' && r.status === 'completed')));
  return { run, threadId, context: sample?.context ?? null };
}

function groupWorkspaces(threads) {
  const groups = new Map();
  for (const thread of threads) {
    const { workspaceKey: key, workspaceName: name, cwd } = thread;
    if (!groups.has(key)) groups.set(key, { key, name, cwd, threads: [] });
    groups.get(key).threads.push(thread);
  }
  return [...groups.values()];
}

function promptPreview(prompt, expanded = false) {
  const full = (prompt || '').replace(/\r\n?/g, '\n');
  const lines = full.split('\n');
  const truncated = !expanded && lines.length > 8;
  return { text: truncated ? lines.slice(0, 6).join('\n') : full, lineCount: lines.length, truncated };
}

module.exports = { groupThreads, groupWorkspaces, contextTarget, promptPreview };
