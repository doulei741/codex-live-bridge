'use strict';

const { normalizeWorkspacePath: workspacePath, groupThreadTurns } = require('../src/workspace-key');

function groupThreads(runs) {
  const threads = [];
  for (const turns of groupThreadTurns(runs)) {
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
  const truncated = !expanded && lines.length > 10;
  return { text: truncated ? lines.slice(0, 10).join('\n') : full, lineCount: lines.length, truncated };
}

module.exports = { groupThreads, groupWorkspaces, contextTarget, promptPreview };
