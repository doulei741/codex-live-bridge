'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { watch } = require('node:fs');
const { ExternalSessionWatcher, readThreadRolloutContext } = require('./external-session-watcher');
const { SettingsStore, readAvailableModels, EFFORTS, POLICY_MODES, SERVICE_TIER_CHOICES } = require('./settings-store');
const { RunStore } = require('./run-store');
const { startCodexRun, startCodexCompact, killRun, isValidResumeThreadId, readLocalCodexConfig, resolveExecutionConfig } = require('./codex-runner');
const { truncateText } = require('./event-parser');
const { formatUsage, formatContextSummary, formatContextAdvisory, reconcileRolloutContext } = require('./usage');

const UI_URI = 'ui://codex-bridge/monitor.html';
const UI_MIME = 'text/html;profile=mcp-app';
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_START_BYTES = 256 * 1024 - 1;
const MONITOR_EVENT_BYTES = 384 * 1024;

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const integer = { type: 'integer' };
const runId = { ...string, minLength: 1 };
const compactTarget = { run_id: runId, thread_id: { ...string, minLength: 1 } };
const serviceTier = { ...string, enum: SERVICE_TIER_CHOICES };
const appOnly = { ui: { visibility: ['app'] } };
const tools = [
  {
    name: 'codex_start',
    description: 'Start Codex asynchronously, resume a previous thread for a follow-up, or open the Codex Live monitor.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: string, cwd: string, title: string, model: string, focus: string,
        conversation_id: { ...string, description: 'Stable Antigravity conversation identifier, when available.' },
        conversation_title: { ...string, description: 'Concise topic for this Antigravity conversation.' },
        mode: { ...string, enum: ['exec', 'review'] },
        reasoning_effort: { ...string, enum: ['auto', 'low', 'medium', 'high', 'xhigh', 'extra_high', 'max', 'ultra'] },
        service_tier: serviceTier,
        resume_thread_id: { ...string, minLength: 1, description: 'Previous Codex threadId from codex_wait or codex_status.' },
        sandbox: { ...string, enum: ['workspace-write', 'read-only'] },
        ephemeral: boolean, skip_git_repo_check: boolean, timeout_ms: integer,
      },
    },
    _meta: {
      ui: { resourceUri: UI_URI },
      'com.google.antigravity/ui': {
        entrypoints: [{ type: 'aux_pane', title: 'Codex Live' }, { type: 'global', title: 'Codex Live' }],
      },
    },
  },
  {
    name: 'codex_wait',
    description: 'Wait for a run to finish and return its output, or return progress when the wait expires.',
    inputSchema: {
      type: 'object',
      properties: { run_id: runId, wait_timeout_ms: { ...integer, minimum: 0 } },
      required: ['run_id'],
    },
  },
  {
    name: 'codex_status',
    description: 'Get details for a run or list recent runs.',
    inputSchema: { type: 'object', properties: { run_id: runId } },
  },
  {
    name: 'codex_compact',
    description: "Compact a Codex thread's context window using native Codex compaction so resumed turns avoid context overflow. Call proactively when codex_wait/codex_status reports CONTEXT_WARNING (>=70%) or CONTEXT_CRITICAL (>=85%).",
    inputSchema: {
      type: 'object',
      properties: { ...compactTarget, cwd: string, conversation_id: string, conversation_title: string,
        wait_timeout_ms: { ...integer, minimum: 0, default: 120_000 } },
    },
  },
  {
    name: 'app_compact_thread',
    description: 'Start native context compaction on an idle Codex thread from the monitor.',
    inputSchema: { type: 'object', properties: compactTarget }, _meta: appOnly,
  },
  {
    name: 'codex_kill',
    description: 'Stop a live Codex run.',
    inputSchema: { type: 'object', properties: { run_id: runId }, required: ['run_id'] },
  },
  {
    name: 'app_get_state',
    description: 'Get the current monitor state and events after a sequence cursor.',
    inputSchema: {
      type: 'object',
      properties: {
        selected_run_id: runId, after_seq: { ...integer, minimum: 0 }, limit: { ...integer, minimum: 1 },
        wait_ms: { ...integer, default: 0, description: 'Wait for a change when caught up. Clamped to 0–2500 milliseconds.' },
        known_run_count: { ...integer, minimum: 0 }, known_status: string,
      },
    },
    _meta: appOnly,
  },
  {
    name: 'app_get_settings',
    description: 'Read shared Codex Live settings, model capabilities and dispatch preview.',
    inputSchema: { type: 'object', properties: {} }, _meta: appOnly,
  },
  {
    name: 'app_update_settings',
    description: 'Update shared defaults and policy for future Codex dispatches.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        model: { ...string, minLength: 1 }, reasoning_effort: { ...string, enum: ['auto', ...EFFORTS] },
        service_tier: serviceTier, policy_mode: { ...string, enum: POLICY_MODES },
      },
    },
    _meta: appOnly,
  },
  {
    name: 'app_kill_run',
    description: 'Stop a Codex run from the monitor.',
    inputSchema: { type: 'object', properties: { run_id: runId }, required: ['run_id'] },
    _meta: appOnly,
  },
  {
    name: 'app_clear_finished',
    description: 'Clear finished runs from the monitor history.',
    inputSchema: { type: 'object', properties: {} },
    _meta: appOnly,
  },
];

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toolResult(text, structuredContent) {
  return { content: [{ type: 'text', text }], structuredContent };
}

function validateArguments(tool, args) {
  const { properties, required = [] } = tool.inputSchema;
  if (!isObject(args)) throw new RpcError(-32602, 'Tool arguments must be an object');
  for (const name of required) {
    if (!Object.hasOwn(args, name)) throw new RpcError(-32602, `Missing argument: ${name}`);
  }
  for (const [name, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, name)) {
      if (tool.inputSchema.additionalProperties === false) throw new RpcError(-32602, 'Unknown argument: ' + name);
      continue;
    }
    const { type, enum: allowed, minimum, minLength } = properties[name];
    const validType = type === 'integer' ? Number.isSafeInteger(value) : typeof value === type;
    if (!validType || (allowed && !allowed.includes(value)) || (['thread_id', 'resume_thread_id'].includes(name) && !isValidResumeThreadId(value))
        || (minimum !== undefined && value < minimum) || (minLength && value.length < minLength)) {
      throw new RpcError(-32602, `Invalid argument: ${name}`);
    }
  }
}

function getState(store, { selected_run_id, after_seq = 0, limit } = {}) {
  const runs = store.listRuns();
  let selectedRun = store.getRun(selected_run_id);
  if (!selectedRun) {
    const preferred = runs.find(run => run.status === 'running') || runs[0];
    selectedRun = preferred ? store.getRun(preferred.runId) : null;
    if (selected_run_id || !selectedRun) after_seq = 0;
  }
  // A server crash can roll the persisted cursor back past the last UI delivery.
  const resetCursor = !!selectedRun && after_seq > selectedRun.eventCount;
  const page = store.getEvents(selectedRun?.runId, resetCursor ? 0 : after_seq, limit);
  return { serverTime: Date.now(), runs, selectedRun, ...page, ...(resetCursor ? { resetCursor } : {}) };
}

async function getMonitorState(store, args) {
  const state = getState(store, args);
  const waitMs = Math.max(0, Math.min(args.wait_ms ?? 0, 2500));
  const id = state.selectedRun?.runId;
  if (!waitMs || state.events.length || (args.selected_run_id && args.selected_run_id !== id)
      || (args.known_run_count !== undefined && args.known_run_count !== state.runs.length)
      || (args.known_status !== undefined && args.known_status !== state.selectedRun?.status)) return state;

  // No await between checking the cursor and subscribing. A wakeup can also mean a
  // different run started or finished; take a fresh snapshot for the sidebar.
  await store.waitForChange(id, state.nextSeq, waitMs);
  const next = getState(store, args);
  if (!args.selected_run_id && next.selectedRun?.runId !== id) {
    return getState(store, { ...args, after_seq: 0 });
  }
  return next;
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

function limitMonitorPage(state) {
  if (state.events.length < 2) return state;
  let bytes = 0;
  for (let i = 0; i < state.events.length; i++) {
    bytes += jsonBytes(state.events[i]) + 1;
    if (i && bytes > MONITOR_EVENT_BYTES) {
      const events = state.events.slice(0, i);
      return { ...state, events, nextSeq: events.at(-1).seq, hasMore: true };
    }
  }
  return state;
}

function previewRun(run) {
  if (!run) return null;
  const preview = { ...run, filesChanged: [], usage: null };
  for (const key of ['title', 'model', 'cwd', 'threadId', 'resumedFromThreadId', 'conversationId', 'conversationTitle']) {
    if (typeof preview[key] === 'string') preview[key] = truncateText(preview[key], 120);
  }
  if (preview.configSource) {
    preview.configSource = { ...preview.configSource };
    for (const key of ['requestedModel', 'requestedEffort', 'requestedServiceTier']) {
      if (preview.configSource[key]) preview.configSource[key] = truncateText(preview.configSource[key], 120);
    }
  }
  for (const key of ['prompt', 'finalOutput', 'stderr', 'error']) {
    if (typeof preview[key] === 'string') preview[key] = truncateText(preview[key], 2_000);
  }
  return preview;
}

const settingsStores = new WeakMap();
const configCache = {};

function sharedSettings(store) {
  if (!settingsStores.has(store)) settingsStores.set(store, new SettingsStore({ dataDir: store.dataDir }));
  return settingsStores.get(store);
}

function settingsPayload(store) {
  const settings = sharedSettings(store).read();
  const localConfig = readLocalCodexConfig(undefined, configCache);
  const availableModels = readAvailableModels();
  const { model, reasoningEffort, serviceTier, configError } = resolveExecutionConfig({ settings, localConfig, availableModels });
  const effectivePreview = { model, reasoningEffort, serviceTier, policyMode: settings.policyMode };
  if (configError) effectivePreview.error = configError;
  return { settings, localConfig, availableModels, effectivePreview };
}

function settingsSummary({ settings, effectivePreview }) {
  return { ...settings, effectiveModel: effectivePreview.model, effectiveEffort: effectivePreview.reasoningEffort,
    effectiveServiceTier: effectivePreview.serviceTier };
}

function runConfigText(run) {
  return `Codex ${run.model || 'n/a'} | effort=${run.reasoningEffort || 'n/a'} | speed=${run.serviceTier || 'n/a'}`;
}

function policyFeedback(run) {
  const source = run?.configSource;
  if (!source) return '';
  const applied = [];
  for (const [field, origin] of [['model', source.modelSource], ['effort', source.effortSource], ['speed', source.serviceTierSource]]) {
    const label = { plugin_enforce: 'enforced', plugin_cap: 'capped', plugin_default: 'default' }[origin];
    if (label) applied.push(field + ' ' + label);
  }
  if (source.capabilityClampedFrom) applied.push('model capability limit');
  if (source.serviceTierClampedFrom) applied.push(`model speed limit (${source.serviceTierClampedFrom} → ${run.serviceTier})`);
  return applied.length ? `Policy applied: ${runConfigText(run)} (${applied.join(', ')}).` : '';
}

function startResult(action, state, activeRunId, summary, context, threadId) {
  const advisory = formatContextAdvisory(context, threadId);
  const payload = {
    action, activeRunId, settingsSummary: summary, runs: state.runs, selectedRun: state.selectedRun, events: [], nextSeq: 0,
    ...(context ? { context } : {}),
  };
  // Reserve enough room for cursor growth and JSON separators when appending events.
  const budget = MAX_START_BYTES - 64;
  let bytes = jsonBytes(payload);
  if (bytes > budget) {
    payload.runs = payload.runs.slice(0, 50).map(previewRun);
    payload.selectedRun = previewRun(payload.selectedRun);
    bytes = jsonBytes(payload);
  }
  for (const event of state.events) {
    bytes += jsonBytes(event) + 1;
    if (bytes > budget) break;
    payload.events.push(event);
    payload.nextSeq = event.seq;
  }
  const text = action === 'started'
    ? `[${runConfigText(state.selectedRun)}]\nCodex run started (run_id: ${activeRunId}). Call codex_wait with {"run_id":"${activeRunId}"} to wait for completion.`
    : `Opened Codex Live monitor. Next dispatch [${runConfigText({
      model: summary.effectiveModel, reasoningEffort: summary.effectiveEffort, serviceTier: summary.effectiveServiceTier,
    })}].`;
  return toolResult([advisory, text, action === 'started' && policyFeedback(state.selectedRun)].filter(Boolean).join('\n'), payload);
}

function buildReviewPrompt(prompt, focus) {
  if (prompt && prompt.trim()) return prompt;
  return [
    'Perform a strict read-only cross-model code review and edge-case audit on this workspace.',
    'Focus on real bugs: concurrency/race conditions, duplicate submissions, rollback/atomicity failures, boundary inputs, contract mismatches against SPEC.md, and missing tests.',
    'Do NOT suggest speculative over-engineering or style nitpicks. For every defect reported, state the exact file/line, concrete reproduction scenario, and minimal test case needed to prove it.',
    focus ? `\nAdditional focus:\n${focus}` : '',
  ].filter(Boolean).join('\n');
}

function formatWaitSummary(result) {
  const { run, timedOutWaiting } = result;
  const sec = (run.durationMs / 1000).toFixed(1);
  const metadata = `[${runConfigText(run)} | sandbox=${run.sandbox} | status=${run.status} | exit=${run.exitCode ?? 'n/a'} | thread=${run.threadId || 'n/a'} | duration=${sec}s]`;
  const header = [runAdvisory(run), metadata, policyFeedback(run),
    formatContextSummary(run.context)].filter(Boolean).join('\n');
  if (timedOutWaiting) {
    return `${header}\nCodex is still running (${run.commandCount} commands, ${run.eventCount} events so far). Call codex_wait again with {"run_id":"${run.runId}"} to continue waiting.`;
  }
  const filesLine = run.filesChanged.length > 0
    ? `Files changed (${run.filesChanged.length}): ${run.filesChanged.map(f => `${f.kind}:${f.path}`).join(', ')}`
    : '';
  return [header, formatUsage(run.usage), filesLine, run.error ? `ERROR: ${run.error}` : '', run.finalOutput || run.stderr].filter(Boolean).join('\n\n');
}

function runAdvisory(run) {
  return formatContextAdvisory(run.context, run.ephemeral ? null : run.threadId);
}

function currentThreadContext(threadId, latest) {
  const rollout = readThreadRolloutContext(threadId, { model: latest?.model, availableModels: readAvailableModels() });
  return reconcileRolloutContext(latest?.context, rollout, latest || {});
}

function persistentThreadRun(store, threadId) {
  const latest = store.findLatestRunByThread(threadId);
  if (!latest?.ephemeral) return latest;
  const persistent = store.findLatestRunByThread(threadId, { persistentOnly: true });
  if (!persistent) throw new RpcError(-32602, 'This ephemeral Codex session has no persistent thread');
  return persistent;
}

function refreshRunContext(store, run) {
  if (!run?.threadId || run.ephemeral) return run;
  // A rollout belongs to the thread. A later turn must never rewrite an earlier turn's meter.
  if (store.findLatestRunByThread(run.threadId, { persistentOnly: true })?.runId !== run.runId) return run;
  const context = currentThreadContext(run.threadId, run);
  if (!context || run.context === context) return run;
  store.updateRunContext(run.runId, context);
  return { ...run, context };
}

async function waitForResult(store, id, waitMs, compact = false) {
  const result = await store.waitForRun(id, waitMs);
  if (!result.run) return { ...toolResult('Run not found.', result), isError: true };
  const run = refreshRunContext(store, result.run);
  const payload = { ...result, run, context: run.context || null,
    contextAdvisory: runAdvisory(run) || null };
  if (compact) Object.assign(payload, { action: 'compacted', activeRunId: id, threadId: run.threadId });
  const isError = !result.timedOutWaiting && run.status !== 'completed';
  return { ...toolResult(formatWaitSummary(payload), payload), ...(isError ? { isError: true } : {}) };
}

function waitDuration(args) {
  // Stay under Antigravity's 180 s per-call RPC deadline.
  return Math.min(150_000, args.wait_timeout_ms ?? 120_000);
}

function compactThread(store, args, fromApp) {
  const requested = args.run_id && store.getRun(args.run_id);
  const threadId = args.thread_id?.trim() || (!requested?.ephemeral && requested?.threadId);
  if (!threadId) throw new RpcError(-32602, 'thread_id or a run_id with a Codex threadId is required');
  if (!isValidResumeThreadId(threadId)) throw new RpcError(-32602, 'Invalid thread_id');
  const latest = persistentThreadRun(store, threadId);
  const config = settingsPayload(store);
  const run = startCodexCompact({
    runStore: store, threadId, trigger: fromApp ? 'manual' : 'gemini', cwd: args.cwd ?? latest?.cwd,
    conversationId: args.conversation_id ?? latest?.conversationId,
    conversationTitle: args.conversation_title ?? latest?.conversationTitle,
    model: latest?.model, reasoningEffort: latest?.reasoningEffort, serviceTier: latest?.serviceTier,
    settings: config.settings, localConfig: config.localConfig, availableModels: config.availableModels,
  });
  if (!fromApp && waitDuration(args) > 0) return waitForResult(store, run.runId, waitDuration(args), true);
  return toolResult(`Compaction started (run_id: ${run.runId}). Call codex_wait with {"run_id":"${run.runId}"} to wait for completion.`,
    { action: 'compacting', activeRunId: run.runId, threadId, run });
}

async function callTool(store, { name, arguments: args = {} }, client) {
  const tool = tools.find(entry => entry.name === name);
  if (!tool) throw new RpcError(-32602, 'Unknown tool');
  validateArguments(tool, args);
  client.markClientActive?.();
  switch (name) {
    case 'codex_start': {
      const config = settingsPayload(store);
      const summary = settingsSummary(config);
      const threadId = args.resume_thread_id?.trim();
      const latest = threadId && persistentThreadRun(store, threadId);
      const context = threadId && currentThreadContext(threadId, latest);
      const isReview = args.mode === 'review';
      const effectivePrompt = isReview ? buildReviewPrompt(args.prompt, args.focus) : (args.prompt || '').trim();
      if (!effectivePrompt) {
        const state = getState(store, { limit: 20 });
        const activeRunId = state.runs.find(run => run.status === 'running')?.runId ?? null;
        return startResult('monitor', state, activeRunId, summary, context, threadId);
      }
      const run = startCodexRun({
        settings: config.settings, localConfig: config.localConfig, availableModels: config.availableModels,
        runStore: store, prompt: effectivePrompt, cwd: args.cwd,
        conversationId: args.conversation_id, conversationTitle: args.conversation_title,
        title: args.title || (isReview ? (args.focus ? `Review: ${args.focus.slice(0, 60)}` : 'Codex read-only review') : undefined),
        mode: args.mode, model: args.model, sandbox: args.sandbox, ephemeral: args.ephemeral,
        reasoningEffort: args.reasoning_effort, serviceTier: args.service_tier, skipGitRepoCheck: args.skip_git_repo_check,
        timeoutMs: args.timeout_ms, resumeThreadId: args.resume_thread_id,
      });
      return startResult('started', getState(store, { selected_run_id: run.runId, limit: 20 }), run.runId, summary, context, threadId);
    }
    case 'codex_wait':
      return waitForResult(store, args.run_id, waitDuration(args));
    case 'app_compact_thread':
    case 'codex_compact':
      return compactThread(store, args, name === 'app_compact_thread');
    case 'codex_status': {
      if (!args.run_id) return toolResult('Recent Codex runs.', { runs: store.listRuns() });
      const run = refreshRunContext(store, store.getRun(args.run_id));
      if (!run) return { ...toolResult('Run not found.', { run: null }), isError: true };
      const advisory = runAdvisory(run);
      return toolResult([advisory, `Codex is ${run.status}.`, formatContextSummary(run.context)].filter(Boolean).join('\n'),
        { run, context: run.context || null, contextAdvisory: advisory || null });
    }
    case 'codex_kill':
    case 'app_kill_run': {
      const run = store.getRun(args.run_id);
      if (run?.externalReadOnly) {
        const message = run.source === 'external' ? 'External CLI session is managed outside this bridge.'
          : 'This run is managed by another bridge process. Stop it from its owning window.';
        return toolResult(message, { runId: args.run_id, killed: false, externalReadOnly: true, run });
      }
      const killed = killRun(args.run_id);
      return toolResult(killed ? 'Codex run stopped.' : 'No live run to stop.',
        { runId: args.run_id, killed, run: store.getRun(args.run_id) });
    }
    case 'app_get_state': {
      const state = limitMonitorPage(await getMonitorState(store, args));
      return toolResult('Codex Live state.', { ...state, settingsSummary: settingsSummary(settingsPayload(store)), hostSupportsAuxPane: client.hostSupportsAuxPane === true });
    }
    case 'app_get_settings':
      return toolResult('Codex Live settings.', settingsPayload(store));
    case 'app_update_settings': {
      const patch = {};
      if (args.model !== undefined) patch.model = args.model;
      if (args.reasoning_effort !== undefined) patch.reasoningEffort = args.reasoning_effort;
      if (args.service_tier !== undefined) patch.serviceTier = args.service_tier;
      if (args.policy_mode !== undefined) patch.policyMode = args.policy_mode;
      try {
        sharedSettings(store).update(patch);
      } catch (error) {
        if (error instanceof TypeError) throw new RpcError(-32602, error.message);
        throw error;
      }
      store.notifyChange();
      return toolResult('Codex Live settings saved.', settingsPayload(store));
    }
    case 'app_clear_finished': {
      const clearedCount = store.clearFinishedRuns();
      return toolResult(`Cleared ${clearedCount} finished runs.`, { clearedCount, runs: store.listRuns() });
    }
  }
}

async function dispatch(store, method, params, client = {}) {
  if (!isObject(params)) throw new RpcError(-32602, 'Parameters must be an object');
  switch (method) {
    case 'initialize': {
      const entrypoints = params.capabilities?.extensions?.['com.google.antigravity/ui']?.entrypoints;
      client.hostSupportsAuxPane = Array.isArray(entrypoints) && entrypoints.includes('aux_pane');
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion)
          ? params.protocolVersion : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'codex-bridge', version: '2.0.0' },
      };
    }
    case 'ping':
      return {};
    case 'resources/list':
      return {
        resources: [{ uri: UI_URI, name: 'Codex Live Monitor', mimeType: UI_MIME, _meta: { ui: { prefersBorder: false } } }],
      };
    case 'resources/read': {
      if (typeof params.uri !== 'string') throw new RpcError(-32602, 'Resource URI is required');
      if (params.uri !== UI_URI) throw new RpcError(-32002, 'Resource not found');
      const htmlPath = process.env.CODEX_BRIDGE_UI_HTML || path.join(__dirname, '..', 'dist', 'ui.html');
      const text = await fs.readFile(htmlPath, 'utf8');
      return { contents: [{ uri: UI_URI, mimeType: UI_MIME, text }] };
    }
    case 'tools/list':
      return { tools };
    case 'tools/call':
      try {
        return await callTool(store, params, client);
      } catch (error) {
        if (error.code === 'THREAD_BUSY') return { ...toolResult(error.message, { run: null, errorCode: 'THREAD_BUSY' }), isError: true };
        if (error.code === 'UNSUPPORTED_EFFORT' || error.code === 'UNSUPPORTED_SERVICE_TIER') throw new RpcError(-32602, error.message);
        if (error.code === 'SETTINGS_UNREADABLE') throw new RpcError(-32603, error.message);
        throw error;
      }
    default:
      throw new RpcError(-32601, 'Method not found');
  }
}

function serveStdio(store, close, markClientActive) {
  const client = { markClientActive };
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = message => {
    if (!process.stdout.destroyed) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  };
  const sendError = (id, code, message) => send({ id, error: { code, message } });

  input.on('line', async line => {
    if (!line.trim()) return;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }
    const hasId = isObject(request) && Object.hasOwn(request, 'id');
    const validId = hasId && (typeof request.id === 'string' || Number.isFinite(request.id));
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string' || (hasId && !validId)) {
      sendError(validId ? request.id : null, -32600, 'Invalid request');
      return;
    }
    if (!hasId) return;
    try {
      const params = Object.hasOwn(request, 'params') ? request.params : {};
      send({ id: request.id, result: await dispatch(store, request.method, params, client) });
    } catch (error) {
      if (!(error instanceof RpcError)) process.stderr.write(`${error.message}\n`);
      sendError(request.id, error instanceof RpcError ? error.code : -32603,
        error instanceof RpcError ? error.message : 'Internal error');
    }
  });
  process.stdout.on('error', error => {
    if (error.code !== 'EPIPE') process.stderr.write(`${error.message}\n`);
    input.close();
  });
  input.once('close', () => {
    for (const run of store.listRuns()) {
      if (run.status === 'running' && !run.externalReadOnly) killRun(run.runId);
    }
    close();
  });
}

function main(args) {
  const dataDirIndex = args.indexOf('--data-dir');
  const dataDir = dataDirIndex === -1
    ? process.env.CODEX_BRIDGE_DATA_DIR || path.join(os.tmpdir(), 'codex-bridge-data')
    : args[dataDirIndex + 1];
  if (!dataDir) throw new Error('--data-dir requires a path');
  const store = new RunStore({ dataDir });
  const external = new ExternalSessionWatcher({ store });
  external.start();
  // Directory watches survive atomic replacement of settings.json.
  let settingsWatch;
  try {
    settingsWatch = watch(dataDir, { persistent: false }, (_, name) => {
      if (!name || name === 'settings.json') store.notifyChange();
    });
    settingsWatch.on('error', () => settingsWatch.close());
  } catch { /* Every state read and dispatch also checks the settings file. */ }
  serveStdio(store, () => {
    settingsWatch?.close();
    external.close();
    store.close();
  }, () => external.markClientActive());
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { dispatch };
