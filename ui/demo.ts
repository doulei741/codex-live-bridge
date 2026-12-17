import type { RunSummary, RunDetail } from './turn';
import type { TimelineEvent as NormalizedEvent } from './timeline';
import type { QueuedMessage, SendArgs, SendResult } from './composer';
import { computeContextTelemetry } from '../src/usage.js';
import { settingsTarget } from '../src/settings-view.js';
import { demoSettings } from './settings';
import type { Quota } from './quota';

export function demoHistory() {
  const demoPages = new Map<string, {detail: RunDetail; events: NormalizedEvent[]}>();
  const now = Date.now();
  const window = (windowMinutes: number, usedPercent: number, remainingHours: number) =>
    ({ windowMinutes, usedPercent, remainingPercent: 100 - usedPercent, resetsAt: Math.floor(now / 1000) + 3600 * remainingHours });
  const quota: Quota = {
    planType: 'pro_max', primary: window(300, 16, 3), secondary: window(10080, 10, 108),
    credits: { hasCredits: true, balance: '25', unlimited: false }, updatedAt: now - 45000,
  };
  function refreshQuota() {
    const used = Math.min(100, quota.primary!.usedPercent + 1);
    quota.primary = { ...quota.primary!, usedPercent: used, remainingPercent: 100 - used };
    quota.updatedAt = Date.now();
    return { ...quota };
  }
  const demoRuns: RunSummary[] = [
    {
      runId: 'run-live-1',
      canSteer: true,
      title: '验证 JSONL 事件解析与边界测试',
      mode: 'exec',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      serviceTier: 'priority',
      sandbox: 'workspace-write',
      cwd: '/work/codex-bridge',
      status: 'running',
      threadId: 'bridge-current',
      resumedFromThreadId: 'bridge-review',
      startedAt: now - 42000,
      finishedAt: null,
      durationMs: 42000,
      exitCode: null,
      eventCount: 7,
      commandCount: 2,
      filesChanged: [
        { path: 'src/event-parser.js', kind: 'add' },
        { path: 'test/event-parser.test.js', kind: 'add' },
      ],
      usage: { input_tokens: 43360, cached_input_tokens: 41600, output_tokens: 612, reasoning_output_tokens: 1200 },
      context: computeContextTelemetry({ usedTokens: 110400, windowTokens: 258400, updatedAt: now }),
    },
    {
      runId: 'run-prev-0',
      title: '复核事件流与规范约定',
      mode: 'review',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      serviceTier: 'default',
      sandbox: 'read-only',
      cwd: '/work/codex-bridge',
      status: 'completed',
      threadId: 'bridge-review',
      startedAt: now - 310000,
      finishedAt: now - 245000,
      durationMs: 65000,
      exitCode: 0,
      eventCount: 11,
      commandCount: 1,
      filesChanged: [],
      usage: { input_tokens: 28100, cached_input_tokens: 20992, output_tokens: 420 },
    },
  ];

  const demoDetail: RunDetail = {
    ...demoRuns[0],
    source: 'bridge', conversationId: 'bridge', conversationTitle: '事件流边界测试', activityPreview: 'npm test',
    configSource: { modelSource: 'local_config', effortSource: 'plugin_enforce', requestedEffort: 'ultra',
      serviceTierSource: 'plugin_enforce', requestedServiceTier: 'ultrafast' },
    prompt:
      '继续上轮审查，补齐事件解析的边界测试。验证 UTF-8 分块、非 JSON 诊断行和输出截断，完成后运行测试。',
    finalOutput: '',
    stderr: '',
    error: null,
  };

  const demoEvents: NormalizedEvent[] = [
    {
      seq: 1,
      ts: now - 39000,
      kind: 'agent_message',
      itemId: 'item_0',
      status: 'completed',
      data: { text: "### 事件解析\n已完成 **边界检查**，正在验证 `event-parser.js`。\n\n" +
        "| 测试场景 | 结果 |\n| --- | --- |\n| 跨分块 UTF-8 字符 | 完整保留 |\n| 超长命令输出 | 安全截断 |\n\n" +
        "```js\nconst events = parseCodexLine(line);\n```" },
    },
    {
      seq: 2,
      ts: now - 34000,
      kind: 'reasoning',
      itemId: 'item_r1',
      status: 'completed',
      data: { text: 'Need to handle both item.started/updated/completed and non-JSON stderr diagnostic lines without throwing.' },
    },
    {
      seq: 3,
      ts: now - 29000,
      startedAt: now - 30400,
      durationMs: 1400,
      kind: 'command',
      itemId: 'item_1',
      status: 'completed',
      data: {
        command: "\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -NoProfile -Command 'node --test test/event-parser.test.js'",
        output: '✔ parses thread.started & turn.completed\n✔ truncates >64KiB command output cleanly\n✔ preserves non-JSON error diagnostics as system_log\nℹ pass 12 / fail 0',
        exitCode: 0,
      },
    },
    {
      seq: 4,
      ts: now - 16000,
      kind: 'file_change',
      itemId: 'item_2',
      status: 'completed',
      data: {
        changes: [
          { path: 'src/event-parser.js', kind: 'add' },
          { path: 'test/event-parser.test.js', kind: 'add' },
        ],
      },
    },
    {
      seq: 5,
      ts: now - 5000,
      startedAt: now - 5000,
      kind: 'command',
      itemId: 'item_3',
      status: 'in_progress',
      data: {
        command: 'npm test',
        output: 'Running full test suite across event-parser, run-store, and mcp-server…',
        exitCode: null,
      },
    },
  ];

  const previous: RunDetail = {
    ...demoRuns[1], conversationId: 'bridge', conversationTitle: '事件流边界测试',
    prompt: ['只读复核增量事件流与 SPEC.md 的约定。', '', '请检查以下边界：', '1. 重放已完成事件', '2. UTF-8 字符跨块', '3. 空行和非 JSON 诊断', '4. 长命令输出', '5. 退出码和耗时', '', '按风险优先级给出建议。'].join('\n'), error: null, stderr: '',
    finalOutput: '## 审查结论\n**建议补测** UTF-8 分块与输出截断。\n1. 补齐边界用例\n2. 运行完整测试',
  };
  const previousEvents = [
    { seq: 1, ts: previous.startedAt, kind: 'system_log', data: {level:'error', text:'发现缺少 UTF-8 分块测试'} },
    { seq: 2, ts: previous.startedAt + 5000, kind: 'command', status: 'completed', durationMs: 1400,
      data: { command: "/bin/bash -lc 'node --test test/event-parser.test.js'", output: '12 tests passed', exitCode: 0 } },
    { seq: 3, ts: previous.finishedAt!, kind: 'run_finished', data: { status:'completed', exitCode:0 } },
  ];
  demoPages.set(demoDetail.runId, { detail: demoDetail, events: demoEvents });
  demoPages.set(previous.runId, { detail: previous, events: previousEvents });
  const external: RunDetail = { ...demoDetail, runId: 'ext-demo-cli', threadId: 'demo-cli', source: 'external',
    model: 'gpt-6.2-astra', reasoningEffort: 'ultra', serviceTier: 'ultrafast',
    externalReadOnly: true, canSteer: false, conversationId: '', conversationTitle: '', title: '核对演示稿资源', prompt: '检查演示稿中的本地图片链接。', cwd: '/work/roadshow-ppt',
    startedAt: now - 231000, resumedFromThreadId: null, filesChanged: [], usage: null, commandCount: 0,
    eventCount: 1, activityPreview: '校验图片链接', configSource: undefined,
    context: computeContextTelemetry({ usedTokens: 191216, windowTokens: 258400, updatedAt: now }) };
  demoPages.set(external.runId, { detail: external, events: [
    { seq: 1, ts: now - 2000, kind: 'agent_message', data: { text: '已读取演示稿清单，正在校验图片链接。' } },
  ] });
  
  const robot: RunDetail = { ...previous, runId: 'sim-review', threadId: 'sim-trajectory', resumedFromThreadId: null,
    conversationTitle: '检查轨迹回放', conversationId: 'simulation', title: '检查轨迹回放', cwd: '/work/robot-sim',
    prompt: '回放最近一次仿真，检查末端轨迹是否连续。', finalOutput: '轨迹连续，所有采样点均在设定的误差范围内。', commandCount: 0 };
  demoPages.set(robot.runId, { detail: robot, events: [{seq: 1, ts: robot.finishedAt!, kind: 'agent_message', data: {text: robot.finalOutput}}] });
  const followup: RunDetail = { ...robot, runId: 'sim-followup', resumedFromThreadId: robot.threadId,
    usage: { input_tokens: 228640, cached_input_tokens: 219520, output_tokens: 360 },
    startedAt: now - 180000, finishedAt: now - 135000, durationMs: 45000, title: '核对采样误差',
    prompt: '继续核对回放数据，列出误差最大的采样区间。', finalOutput: '末段采样误差最大，仍在允许范围内。',
    context: computeContextTelemetry({ usedTokens: 229000, windowTokens: 258400, updatedAt: now - 135000 }) };
  demoPages.set(followup.runId, { detail: followup, events: [{ seq: 1, ts: followup.finishedAt!, kind: 'agent_message',
    data: { text: followup.finalOutput } }] });
  const handoff: RunDetail = { ...previous, runId: 'history-sync', threadId: 'bridge-sync', conversationId: 'sync',
    title: '验证跨窗口同步', conversationTitle: '跨窗口历史同步', mode: 'exec', sandbox: 'workspace-write',
    prompt: '修复历史同步后，验证跨窗口读取。', finalOutput: '已修复增量读取并通过单元测试。还需在两个窗口验证。',
    commandCount: 0, filesChanged: [{ path: 'src/run-store.js', kind: 'update' }],
    usage: { input_tokens: 185600, cached_input_tokens: 178176, output_tokens: 448 },
    context: computeContextTelemetry({ usedTokens: 186048, windowTokens: 258400, compactionCount: 2, updatedAt: previous.finishedAt }) };
  demoPages.set(handoff.runId, { detail: handoff, events: [{ seq: 1, ts: handoff.finishedAt!, kind: 'agent_message',
    data: { text: handoff.finalOutput } }] });
  for (const page of demoPages.values()) page.detail.eventCount = page.events.at(-1)?.seq || 0;
  const settings = demoSettings({ workspaceKey: settingsTarget({}, external).workspaceKey,
    conversationKey: settingsTarget({}, robot).conversationKey });
  const queue = new Map<string, QueuedMessage & { runId: string }>();
  function send({ run_id, prompt, delivery, workspace_key }: SendArgs): SendResult {
    const page = demoPages.get(run_id || '');
    const run = page?.detail;
    const ts = Date.now();
    const id = crypto.randomUUID();
    if (page && run?.status === 'running') {
      if (delivery === 'queue') {
        if ([...queue.values()].filter(item => item.runId === run.runId).length >= 10) throw new Error('每个会话最多排队 10 条指令');
        const queuedItem = { id, prompt, runId: run.runId };
        queue.set(id, queuedItem);
        return { action: 'queued', queuedItem };
      }
      page.events.push(
        { seq: ++run.eventCount, ts, kind: 'user_steer', status: 'completed', data: { text: prompt, delivery: 'steered' } },
        { seq: ++run.eventCount, ts, kind: 'agent_message', status: 'completed', data: { text: '收到，我会按这条补充指令继续。' } },
      );
      (run.steeredMessages ??= []).push({ text: prompt, ts });
      return { action: 'steered' };
    }
    const { model, reasoningEffort, serviceTier } = settings({ workspace_key }, run).effectivePreview;
    const detail: RunDetail = {
      ...run, runId: id, mode: 'exec', trigger: 'user', source: 'bridge', externalReadOnly: false, canSteer: false,
      title: prompt.slice(0, 72), prompt, model, reasoningEffort, serviceTier, configSource: undefined, steeredMessages: [],
      sandbox: run?.sandbox || 'workspace-write', cwd: run?.cwd || workspace_key || '/work/codex-bridge',
      threadId: run?.threadId || id, resumedFromThreadId: run?.threadId, status: 'completed',
      startedAt: ts, finishedAt: ts, durationMs: 0, exitCode: 0, stderr: '', error: null, finalOutput: '已收到你的指令。',
      eventCount: 1, commandCount: 0, filesChanged: [], usage: null, activityPreview: '',
    };
    demoPages.set(id, { detail, events: [{ seq: 1, ts, kind: 'agent_message', status: 'completed', data: { text: detail.finalOutput } }] });
    return { action: 'started', run: detail };
  }
  return { pages: demoPages, settings, queue, send, get quota() { return { ...quota }; }, refreshQuota };
}

export function demoCompact(run: RunSummary) {
  const now = Date.now();
  const before = run.context;
  const windowTokens = before?.windowTokens ?? 258400;
  const afterTokens = Math.min(before?.usedTokens ?? 36700, 36700);
  const context = computeContextTelemetry({ usedTokens: afterTokens, windowTokens, source: 'app_server',
    compactionCount: (before?.compactionCount || 0) + 1, beforeCompactTokens: before?.usedTokens,
    afterCompactTokens: afterTokens, lastCompactedAt: now, updatedAt: now });
  const detail: RunDetail = { ...run, runId: 'demo-compact-' + crypto.randomUUID(), source: 'bridge', externalReadOnly: false,
    mode: 'compact', trigger: 'manual', sandbox: 'read-only', resumedFromThreadId: run.threadId, title: '手动压缩上下文', status: 'completed',
    prompt: '用户在 Codex Live 手动触发原生上下文压缩（/compact）', finalOutput: '上下文已压缩，可以继续当前线程。',
    usage: null, context, startedAt: now, finishedAt: now, durationMs: 0, exitCode: 0, stderr: '', error: null,
    eventCount: 1, commandCount: 0, filesChanged: [], activityPreview: '' };
  const events: NormalizedEvent[] = [{ seq: 1, ts: now, kind: 'context_compaction', status: 'completed',
    data: { beforeTokens: before?.usedTokens, afterTokens, windowTokens, beforePercent: before?.usedPercent,
      afterPercent: context.usedPercent, savedTokens: before ? before.usedTokens - afterTokens : null } }];
  return { detail, events };
}
