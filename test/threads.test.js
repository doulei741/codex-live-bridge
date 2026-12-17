'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { groupThreads, groupWorkspaces, contextTarget, promptPreview } = require('../ui/threads');
const { threadRunIds } = require('../src/workspace-key');
const { prettifyCommand, buildThreadReport, fileUri } = require('../ui/ui-utils');
const { PollLoop } = require('../ui/poll-loop');

function run(i, props = {}) {
  return { runId: 'r' + i, title: 'Task ' + i, cwd: '/projects/example', startedAt: i,
    status: 'completed', ...props };
}

test('a live card uses its active Codex session within a mixed Gemini conversation', () => {
  const session = { conversationId: 'shared' };
  const active = run(1, { ...session, threadId: 'A', status: 'running', context: { usedPercent: 89 } });
  const finished = run(2, { ...session, threadId: 'B', context: { usedPercent: 12 } });
  let [thread] = groupThreads([finished, active]);
  assert.deepEqual(contextTarget(thread), { run: active, threadId: 'A', context: active.context });
  const ephemeral = run(3, { ...session, threadId: 'temporary', ephemeral: true, context: { usedPercent: 92 } });
  [thread] = groupThreads([ephemeral, finished]);
  assert.deepEqual(contextTarget(thread), { run: ephemeral, threadId: null, context: ephemeral.context });
});

test('a successful compaction with no final count resets context until a new sample exists', () => {
  const first = run(1, { threadId: 'A', context: { usedPercent: 89 } });
  const compact = run(2, { threadId: 'A', mode: 'compact', context: null });
  const resume = run(3, { threadId: 'A', status: 'running', context: null });
  for (const turns of [[compact, first], [resume, compact, first]]) {
    const [thread] = groupThreads(turns);
    assert.equal(contextTarget(thread).context, null);
    assert.equal(thread.turns[0].context.usedPercent, 89);
  }
  const [before] = groupThreads([resume, first]);
  assert.equal(contextTarget(before).context, first.context);
});

test('conversation and resume links compose transitively regardless of arrival order', () => {
  const first = run(1, { cwd: 'C:\\dev\\bridge\\', conversationId: 'A', conversationTitle: 'Bridge' });
  const second = run(2, { cwd: 'c:/dev/other/../BRIDGE', conversationId: 'A', threadId: 't2' });
  const third = run(3, { resumedFromThreadId: 't2', threadId: 't3', conversationTitle: 'Build review' });
  const fourth = run(4, { resumedFromThreadId: 't3', status: 'running' });
  const separate = run(5, { conversationId: 'A' });
  const input = [separate, fourth, third, second, first];
  const [thread, other] = groupThreads(input);
  assert.deepEqual(thread.turns, [first, second, third, fourth]);
  for (const run of thread.turns) {
    assert.deepEqual(threadRunIds(input, run.runId), thread.turns.map(t => t.runId));
  }
  assert.deepEqual(threadRunIds(input, separate.runId), [separate.runId]);
  assert.deepEqual(threadRunIds(input, 'missing'), []);
  assert.equal(thread.title, 'Build review');
  assert.equal(thread.id, first.runId);
  assert.equal(thread.active, fourth);
  assert.equal(thread.latest, fourth);
  assert.deepEqual(other.turns, [separate]);
  assert.equal(input[0], separate);
});

test('standalone external runs, shared Codex IDs, roots and same-name workspaces', () => {
  const threads = groupThreads([
    run(1, { cwd: '\\\\Host\\Share\\project', threadId: 'a', source: 'external' }),
    run(2, { cwd: '//host/share/project/', threadId: 'a', source: 'external', status: 'running' }),
    run(3, { cwd: '/home/a/project', conversationId: ' ', status: 'running' }),
    run(4, { cwd: '/home/b/project' }), run(5, { cwd: '/home/a/project/' }), run(6, { cwd: '/' }),
  ]);
  assert.equal(threads.length, 5);
  assert.equal(threads.filter(t => t.active).length, 2);
  assert.equal(threads.find(t => t.external).turns.length, 2);
  const groups = groupWorkspaces(threads);
  assert.equal(groups.length, 4);
  assert.equal(groups.filter(w => w.name === 'project').length, 3);
  assert.equal(groups.find(w => w.key === '/home/a/project').threads.length, 2);
  assert.equal(groups.find(w => w.key === '/').name, '/');
});

test('same-tick resumed dispatches preserve the store order even with random UUIDs', () => {
  const first = run(1, { runId: 'z', threadId: 'a' });
  const follow = run(1, { runId: 'b', resumedFromThreadId: 'a', threadId: 'a' });
  assert.deepEqual(groupThreads([follow, first])[0].turns, [first, follow]);
  const fork = run(1, { runId: 'c', resumedFromThreadId: 'a', threadId: 'next' });
  const last = run(1, { runId: 'a', resumedFromThreadId: 'next', threadId: 'last' });
  assert.deepEqual(groupThreads([first, last, fork])[0].turns, [first, fork, last]);
});

test('prompt preview shows ten whole lines before offering expansion', () => {
  const lines = Array.from({ length: 11 }, (_, i) => '行 ' + (i + 1));
  const ten = lines.slice(0, 10).join('\n');
  assert.deepEqual(promptPreview(ten), { text: ten, lineCount: 10, truncated: false });
  assert.deepEqual(promptPreview(lines.join('\r\n')), { text: ten, lineCount: 11, truncated: true });
  assert.equal(promptPreview(lines.join('\n'), true).text, lines.join('\n'));
});

test('whole-thread report includes ordered prompts, commentary, commands and answers', () => {
  const turns = [1, 2].map(i => ({ run: run(i, { conversationTitle: 'Build', prompt: 'Prompt ' + i,
    finalOutput: 'Answer ' + i }), events: [{ kind: 'agent_message', data: { text: 'Progress ' + i } },
    { kind: 'command', data: { command: 'echo ' + i, output: 'log ' + i, exitCode: 0 } }] }));
  const report = buildThreadReport(turns);
  assert.ok(report.startsWith('# Build\n\n## 第 1 轮'));
  const snippets = ['Prompt 1', 'echo 1', 'log 1', 'Progress 1', 'Answer 1', '第 2 轮',
    'Prompt 2', 'echo 2', 'log 2', 'Progress 2', 'Answer 2'];
  let offset = 0;
  for (const snippet of snippets) {
    const found = report.indexOf(snippet, offset);
    assert.ok(found >= offset, snippet);
    offset = found + snippet.length;
  }
});

test('unwrap shell commands on macOS/Linux and encode POSIX file paths', () => {
  for (const launcher of ['/bin/bash -lc', '/bin/zsh -lc', '/usr/bin/env bash -lc', 'bash -lc', 'zsh -lc', 'sh -c']) {
    assert.equal(prettifyCommand(launcher + " 'npm test && echo ok'"), 'npm test && echo ok');
  }
  assert.equal(prettifyCommand("bash -lc 'echo '\"'\"'ok'\"'\"''"), "echo 'ok'");
  assert.equal(prettifyCommand('bash -lc "echo \\"a b\\""'), 'echo "a b"');
  assert.equal(prettifyCommand('bash -l script.sh'), 'bash -l script.sh');
  assert.equal(fileUri('/Users/developer/sample', 'a #.js'), 'file:///Users/developer/sample/a%20%23.js');
  assert.equal(fileUri('/home/developer/sample', 'a\\b.js'), 'file:///home/developer/sample/a%5Cb.js');
});

test('hidden polling aborts held calls, ignores stale pages and wakes without holding', async () => {
  const reads = [], applied = [];
  const loop = new PollLoop({ read: (wait, signal) => new Promise(resolve => reads.push({ wait, signal, resolve })),
    apply: page => applied.push(page), active: () => true, onError: assert.fail });
  try {
    const first = loop.start();
    reads[0].resolve({});
    await first;
    assert.equal(reads[1].wait, 2000);
    loop.setVisible(false);
    assert.ok(reads[1].signal.aborted);
    loop.start();
    assert.equal(reads.length, 2);
    reads[1].resolve({ stale: true });
    await Promise.resolve();
    loop.setVisible(true);
    loop.setVisible(true);
    assert.deepEqual(reads.map(r => r.wait), [0, 2000, 0]);
    assert.deepEqual(applied, [{}]);
  } finally { loop.stop(); }
});
