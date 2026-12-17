'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { escapeHtml, renderMarkdown, prettifyCommand, formatItemDuration, fileUri, eventFilters,
  exportMarkdown, formatRunConfig, modelContext, updateOutputText, trimExpiredRows } = require('../ui/ui-utils.js');
const { PollLoop } = require('../ui/poll-loop.js');
const { cacheHitRate, formatContextUsage, contextRemindText, buildHandoffPrompt } = require('../ui/ui-utils.js');
const { computeContextTelemetry } = require('../src/usage.js');

test('Markdown tables, quotes and rules escape cell contents and respect fences', () => {
  const html = renderMarkdown([
    '| Name | Value |', '| :--- | ---: |', '| **path** | a\\|b |',
    '| <img onerror="bad"> | ' + '\x60<script>\x60' + ' |', '| short |',
    '', '> **Note**', '> <svg onload=x>', '---', '~~~', 'a | b', '--- | ---', '> test', '---', '~~~',
  ].join('\n'));
  assert.match(html, /class="md-table-wrap"><table><thead><tr><th>Name<\/th><th align="right">Value/);
  assert.match(html, /<td><strong>path<\/strong><\/td><td align="right">a\|b<\/td>/);
  assert.match(html, /<td>short<\/td><td align="right"><\/td>/);
  assert.match(html, /<code>&lt;script&gt;<\/code>/);
  assert.match(html, /<blockquote><p><strong>Note<\/strong><\/p><p>&lt;svg onload=x&gt;<\/p><\/blockquote><hr>/);
  assert.doesNotMatch(html, /<(?:img|script|svg)/);
  assert.equal(html.match(/<table>/g).length, 1);
  assert.match(html, /<pre><code>a \| b\n--- \| ---\n&gt; test\n---<\/code>/);
  assert.doesNotMatch(renderMarkdown('a | b\n| --- |'), /<table>/);
  assert.match(renderMarkdown('a | b\n--- | :---:\n1 | 2'), /<td align="center">2/);
});

test('context labels, Markdown snapshots and Gemini reminders use the selected thread telemetry', () => {
  const context = computeContextTelemetry({ usedTokens: 229000, windowTokens: 258400 });
  const run = { title: 'Trajectory', threadId: 'T1', context };
  assert.equal(formatContextUsage(null), '上下文 待统计');
  assert.equal(formatContextUsage(context), '上下文 88.6% · 229.0k / 258.4k');
  assert.equal(contextRemindText(run), 'Codex thread T1 is at 88.6% context (229.0k/258.4k). '
    + 'Please prioritize calling codex_compact({"thread_id":"T1"}) before sending further resumed turns.');
  assert.equal(contextRemindText({ context }), '');
  assert.equal(contextRemindText({ ...run, ephemeral: true }), '');
  assert.equal(contextRemindText({ ...run, context: { ...context, status: 'normal' } }), '');
  assert.match(exportMarkdown(run, []), /- Context: 229\.0k \/ 258\.4k \(88\.6%, 29\.4k left\)/);
});

test('context labels include the latest valid cache rate and compaction count', () => {
  const context = computeContextTelemetry({ usedTokens: 72000, windowTokens: 100000, compactionCount: 2 });
  const usage = { input_tokens: 5000, cached_input_tokens: 4800 };
  assert.equal(cacheHitRate(usage), 96);
  assert.equal(formatContextUsage(null, usage), '上下文 待统计 · 缓存 96%');
  assert.equal(formatContextUsage(context, usage), '上下文 72% · 72.0k / 100.0k · 缓存 96% · 已压缩 2 次');
  assert.equal(formatContextUsage(context), '上下文 72% · 72.0k / 100.0k · 已压缩 2 次');
  assert.equal(formatContextUsage(context, { input_tokens: 0 }), formatContextUsage(context));
  assert.match(formatContextUsage(context, { input_tokens: 5, cached_input_tokens: 0 }), /缓存 0%/);
});

test('handoff reminders take priority even below the normal warning threshold', () => {
  const context = { usedPercent: 65, compactionCount: 1, handoffRecommended: true, status: 'normal' };
  const reminder = contextRemindText({ threadId: 'T1', context });
  assert.match(reminder, /T1.*compacted 1x.*65%/);
  assert.match(reminder, /handoff summary.*fresh Codex thread.*omit resume_thread_id/);
  assert.doesNotMatch(reminder, /codex_compact/);
  assert.equal(contextRemindText({ threadId: 'T1', ephemeral: true, context }), '');
});

test('handoff prompt includes recent work and unique paths without dumping raw prompts or commands', () => {
  const context = computeContextTelemetry({ usedTokens: 72000, windowTokens: 100000, compactionCount: 2 });
  const turns = [
    { run: { title: 'Review', conversationTitle: 'Widget', threadId: 'T1', filesChanged: [{ path: 'a.js' }],
      finalOutput: 'Old answer', prompt: 'Raw prompt' }, events: [{ kind: 'command', data: { output: 'Build log' } }] },
    { run: { title: 'Repair', cwd: '/work', threadId: 'T1', filesChanged: [{ path: 'a.js' }, { path: 'b.js' }],
      context, finalOutput: 'Verified fixes. ' + 'x'.repeat(8000) } },
    { run: { title: 'Retest', cwd: '/work', resumedFromThreadId: 'T1', status: 'running' } },
  ];
  const handoff = buildHandoffPrompt(turns);
  for (const part of ['fresh Codex thread', 'omit resume_thread_id', 'Widget', '/work', 'T1', '72%', 'compacted 2x',
    'a.js', 'b.js', 'Repair', 'Retest', 'Verified fixes.']) assert.ok(handoff.includes(part), part);
  assert.equal(handoff.match(/a\.js/g).length, 1);
  assert.doesNotMatch(handoff, /Old answer|Raw prompt|Build log|undefined/);
  assert.ok(handoff.length < 3000);
  assert.equal(buildHandoffPrompt([]), '');
  const legacy = buildHandoffPrompt([{ title: 'Legacy', cwd: '/old' }]);
  assert.match(legacy, /Legacy/);
  assert.doesNotMatch(legacy, /undefined|null|NaN/);
});

test('command previews unwrap only recognized PowerShell/cmd invocations and preserve arguments', () => {
  const cases = [
    ['"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command \'Get-ChildItem . -Recurse\'', 'Get-ChildItem . -Recurse'],
    ['powershell.exe -NoProfile -Command "npm test"', 'npm test'],
    ['pwsh -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -c \'echo \'\'ok\'\'\'', "echo 'ok'"],
    ['C:\\Windows\\System32\\cmd.exe /D /S /C "npm run build"', 'npm run build'],
    ['CMD /c dir && echo ok', 'dir && echo ok'],
    ['cmd /c "two words.exe" "two args"', '"two words.exe" "two args"'],
    ['pwsh -Command "two\nlines"', 'two\nlines'],
    ['cmd /k dir', 'cmd /k dir'],
    ['pwsh -File C:\\work\\test.ps1', 'pwsh -File C:\\work\\test.ps1'],
    ['echo powershell.exe -Command test', 'echo powershell.exe -Command test'],
    ['my-pwsh.exe -Command test', 'my-pwsh.exe -Command test'],
    [null, ''],
  ];
  for (const [raw, expected] of cases) assert.equal(prettifyCommand(raw), expected, String(raw));
});

test('Markdown escapes source before formatting and uses inert language labels and code', () => {
  assert.equal(escapeHtml('&<>"\''), '&amp;&lt;&gt;&quot;&#39;');
  const fence = String.fromCharCode(96).repeat(3);
  const text = ['# <b>title</b>', '**hello** ' + String.fromCharCode(96) + '**literal**' + String.fromCharCode(96),
    '- <script>0</script>', '- &lt;x&gt;', '1. one', '2. two', '',
    fence + '"><img/src=x/onerror=1>', '<script>**literal**</script>', fence].join('\n');
  const html = renderMarkdown(text);
  assert.match(html, /<h1>&lt;b&gt;title&lt;\/b&gt;<\/h1>/);
  assert.match(html, /<strong>hello<\/strong> <code>\*\*literal\*\*<\/code>/);
  assert.match(html, /<ul><li>&lt;script&gt;0&lt;\/script&gt;<\/li><li>&amp;lt;x&amp;gt;<\/li><\/ul>/);
  assert.match(html, /<ol><li>one<\/li><li>two<\/li><\/ol>/);
  assert.match(html, /&quot;&gt;&lt;img\/src=x\/onerror=1&gt;/);
  assert.match(html, /<code>&lt;script&gt;\*\*literal\*\*&lt;\/script&gt;<\/code>/);
  assert.match(html, /<button[^>]+data-copy-code/);
  assert.doesNotMatch(html, /<script|<img/i);
  assert.equal(renderMarkdown(null), '');
});

test('fences accept CRLF, preserve inner backticks, and close safely at EOF', () => {
  const html = renderMarkdown('~~~~js\r\n**literal**\r\n~~~\r\n');
  assert.match(html, /<code>\*\*literal\*\*\n~~~\n<\/code><\/pre><\/div>$/);
});

test('incremental output edits preserve the unchanged prefix, suffix and DOM text node', () => {
  const calls = [];
  const node = {
    data: 'selected sentinel\nprogress 100%\nfixed tail',
    appendData(s) { calls.push(['append', s]); this.data += s; },
    replaceData(start, count, text) {
      calls.push([start, count, text]);
      this.data = this.data.slice(0, start) + text + this.data.slice(start + count);
    },
  };
  const idx = node.data.indexOf('100%');
  updateOutputText(node, node.data.replace('100%', '99%'));
  assert.deepEqual(calls, [[idx, 3, '99']]);
  updateOutputText(node, node.data + ' appended');
  updateOutputText(node, node.data);
  assert.deepEqual(calls, [[idx, 3, '99'], ['append', ' appended']]);
  updateOutputText(node, '');
  assert.equal(node.data, '');
});

test('retention removes only expired latest events and preserves updated items at the boundary', () => {
  const updated = { key:'original command' };
  const latest = new Map([[1, updated], [2, 'old message'], [3, 'recent command']]);
  latest.delete(1);
  latest.set(4, updated);
  const removed = [];
  trimExpiredRows(latest, 0, row => removed.push(row));
  trimExpiredRows(latest, 3, row => removed.push(row));
  assert.deepEqual(removed, ['old message']);
  assert.deepEqual([...latest.keys()], [3, 4]);
  assert.equal(latest.get(4), updated);
});

test('fileView URIs encode path segments across relative, drive, POSIX, and UNC paths', () => {
  assert.equal(fileUri('C:\\proj\\', 'a #?.js'), 'file:///C:/proj/a%20%23%3F.js');
  assert.equal(fileUri('/ignored', 'D:\\目录\\a%'), 'file:///D:/%E7%9B%AE%E5%BD%95/a%25');
  assert.equal(fileUri('', '/tmp/#x'), 'file:///tmp/%23x');
  assert.equal(fileUri('', '\\\\server\\share\\x y'), 'file://server/share/x%20y');
});

test('error filter overlaps command, tool and message categories and recognizes terminal failures', () => {
  const tags = (kind, data, status = 'completed') => eventFilters({kind, data, status});
  assert.deepEqual(tags('command', {exitCode:1}), ['all','command','error']);
  assert.deepEqual(tags('command', {exitCode:0}), ['all','command']);
  assert.deepEqual(tags('tool_call', {error:'oops'}), ['all','command','error']);
  assert.deepEqual(tags('agent_message', {}, 'failed'), ['all','message','error']);
  assert.deepEqual(tags('file_change', {}), ['all','file']);
  assert.deepEqual(tags('system_log', {level:'error'}), ['all','error']);
  assert.deepEqual(tags('run_finished', {status:'timed_out'}), ['all','error']);
});

test('export reports raw shell and separates prompt, output fences, files, final answer and cache telemetry', () => {
  const raw = 'pwsh -Command "npm test"';
  const marker = String.fromCharCode(96).repeat(3);
  const run = { title:'Fix', runId:'R1', threadId:'T1', resumedFromThreadId:'T0', status:'failed', model:'model',
    reasoningEffort:'ultra', serviceTier:'priority', mode:'exec', sandbox:'workspace-write', cwd:'/w', durationMs:1400,
    prompt:'Please ' + marker + ' test', error:'retry needed', filesChanged:[{path:'a.js',kind:'add'}],
    finalOutput:'## Done', usage:{input_tokens:43360, cached_input_tokens:36864, output_tokens:612, reasoning_output_tokens:1200} };
  const report = exportMarkdown(run, [{kind:'command', status:'completed', durationMs:1400, data:{command:raw, output:'hello', exitCode:0}}]);
  for (const part of ['# Fix', 'R1', 'T0', 'T1', '- Model: model', '- Effort: ultra', '- Speed / 速度: priority（快速）',
    '43.4k in (85% cached) · 612 out · 1.2k reasoning',
    marker + marker[0] + '\nPlease ' + marker + ' test', raw, 'exit 0 · 1.4s', 'hello', 'add · a.js', 'retry needed', '## Done']) {
    assert.ok(report.includes(part), part);
  }
  assert.equal(formatItemDuration(null), '');
  assert.equal(formatItemDuration(0), '0s');
  const context = modelContext({...run, finalOutput:'✓'.repeat(5000)});
  assert.ok(context.includes('R1 · failed') && context.includes('add a.js') && context.includes('retry needed'));
  assert.ok(context.includes('model · ultra · 快速'));
  assert.ok(context.length < 4800 && !context.includes(raw));
});

test('live user instructions stay in dialogue order and export as literal prompt text', () => {
  const steer = { kind: 'user_steer', status: 'completed', data: { text: 'Check\n```\n# Important' } };
  assert.deepEqual(eventFilters(steer), ['all', 'message']);
  const report = exportMarkdown({ title: 'Fix', trigger: 'user', prompt: 'Please fix', finalOutput: 'Done' }, [
    { kind: 'agent_message', data: { text: 'Starting' } },
    steer,
    { kind: 'agent_message', data: { text: 'Understood' } },
    { kind: 'agent_message', data: { text: 'Done' } },
  ]);
  assert.match(report, /## Prompt · 用户 → GPT/);
  assert.ok(report.includes('Starting\n\n**用户实时插话 → GPT**\n\n````\n' + steer.data.text + '\n````\n\nUnderstood'));
  assert.equal(report.match(/Done/g).length, 1);
});

test('monitor labels distinguish every recorded speed from legacy runs with no tier', () => {
  const run = { model: 'gpt', reasoningEffort: 'high' };
  for (const [serviceTier, label] of [['default', '标准'], ['priority', '快速'], ['ultrafast', '超快'], [null, '速度未记录']]) {
    assert.equal(formatRunConfig({ ...run, serviceTier }), 'gpt · high · ' + label);
  }
  assert.equal(formatRunConfig(run), 'gpt · high · 速度未记录');
  assert.ok(exportMarkdown(run, []).includes('- Speed / 速度: 未记录'));
});

function pollFixture(t) {
  const reads = [];
  const received = [];
  const errors = [];
  const loop = new PollLoop({
    read(wait, signal) {
      return new Promise((resolve, reject) => reads.push({ wait, signal, resolve, reject }));
    },
    apply: page => received.push(page),
    active: () => true,
    onError: e => errors.push(e),
  });
  t.after(() => loop.stop());
  return {reads, received, errors, loop};
}

test('manual switches/kill invalidate held requests even when the transport ignores abort', async t => {
  const {reads, received, errors, loop} = pollFixture(t);
  const stale = loop.start();
  const newer = loop.start();
  assert.ok(reads[0].signal.aborted);
  assert.equal(reads[1].wait, 0);
  reads[1].resolve({ id:'new' });
  await newer;
  reads[0].resolve({ id:'old' });
  await stale;
  assert.deepEqual(received, [{id:'new'}]);
  const afterSwitch = loop.start();
  const request = reads.at(-1);
  loop.stop(); // Kill dispatched before the current page returned.
  assert.ok(request.signal.aborted);
  request.reject(new Error('late failure'));
  await afterSwitch;
  assert.deepEqual(errors, []);
  assert.equal(received.length, 1);
});

test('initial/drain reads are instant; an active run then enters a held 2s poll', async t => {
  const waits = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const loop = new PollLoop({
    read: async wait => {
      waits.push(wait);
      if (wait === 2000) { release(); return new Promise(() => {}); }
      return {hasMore: waits.length === 1};
    },
    apply() {}, onError: assert.fail, active: () => true,
  });
  t.after(() => loop.stop());
  await loop.start();
  await held;
  assert.deepEqual(waits, [0, 0, 2000]);
});

test('idle state backs off and a switched selection interrupts the delay immediately', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const waits = [];
  const loop = new PollLoop({read: async wait => { waits.push(wait); return {}; },
    apply() {}, onError:assert.fail, active:() => false, idleMs:3000});
  t.after(() => loop.stop());
  await loop.start();
  t.mock.timers.tick(2999);
  assert.deepEqual(waits, [0]);
  await loop.start();
  t.mock.timers.tick(1);
  assert.deepEqual(waits, [0,0]);
  t.mock.timers.tick(2999);
  assert.deepEqual(waits, [0,0,0]);
});
