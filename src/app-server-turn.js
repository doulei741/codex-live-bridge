'use strict';

const { randomUUID } = require('node:crypto');
const { parseAppServerItem, systemLog, truncateText, TEXT_LIMIT } = require('./event-parser');
const { computeContextTelemetry } = require('./usage');

const DELTAS = new Map([
  ['item/agentMessage/delta', 'agentMessage'],
  ['item/commandExecution/outputDelta', 'commandExecution'],
  ['item/reasoning/summaryTextDelta', 'reasoning'],
  ['item/reasoning/textDelta', 'reasoning'],
]);

function itemStream(emit) {
  const open = new Map();
  let timer;

  function update(stream) {
    const { event, field, text, length } = stream;
    return { ...event, data: { ...event.data, [field]: truncateText(text, TEXT_LIMIT, length) } };
  }

  function flush() {
    timer = null;
    for (const stream of open.values()) {
      if (stream.dirty) emit(update(stream));
      stream.dirty = false;
    }
  }

  function track(event) {
    const field = event.kind === 'command' ? 'output' : 'text';
    const text = event.data[field];
    const stream = { event, field, text, length: text.length };
    open.set(event.itemId, stream);
    return stream;
  }

  function delta(type, { itemId, delta }) {
    if (!itemId || typeof delta !== 'string' || !delta) return;
    const stream = open.get(itemId) || track(parseAppServerItem({ type, id: itemId }, false));
    const saturated = stream.length > TEXT_LIMIT;
    stream.length += delta.length;
    if (saturated) return;
    stream.text += delta.slice(0, TEXT_LIMIT - stream.text.length);
    stream.dirty = true;
    timer ??= setTimeout(flush, 150);
  }

  function item(event) {
    if (!event) return;
    if (event.itemId && ['agent_message', 'command', 'reasoning'].includes(event.kind)) {
      if (event.status === 'in_progress') track(event);
      else {
        const stream = open.get(event.itemId);
        open.delete(event.itemId);
        // A completed item can contain the full canonical text, or only its
        // status and exit code. Never append the text to an existing delta.
        if (stream) {
          const { field } = stream;
          if (!event.data[field]) event.data[field] = update(stream).data[field];
          if (field === 'output') event.data.command ||= stream.event.data.command;
          else if (stream.event.data.phase) event.data.phase ||= stream.event.data.phase;
        }
      }
    }
    emit(event);
  }

  function close() {
    clearTimeout(timer);
    flush();
    open.clear();
  }
  return { item, delta, close };
}

// A refresh can arrive as soon as the process is in activeRuns, even before
// initialize returns. Queue it behind initialized and keep it out of turn events.
function createAccountChannel(stdin, onRateLimits, nextId) {
  let ready = false;
  let pending;

  function write(message) {
    stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  function initialize(version = '2.2.0') {
    write({ id: 1, method: 'initialize', params: { clientInfo: { name: 'codex-bridge', version } } });
  }
  function sendRead() {
    if (!ready || !pending) return;
    try {
      write({ id: pending.id, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } });
    } catch (error) { close(error); }
  }
  function initialized() {
    write({ method: 'initialized', params: {} });
    ready = true;
    sendRead();
  }
  function read(timeoutMs) {
    if (pending) return pending.promise;
    const id = nextId();
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => close(new Error('account/rateLimits/read timed out')), timeoutMs);
      pending = { id, resolve, reject, timer };
    });
    pending.promise = promise;
    sendRead();
    return promise;
  }
  function close(error) {
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.reject(error || new Error('App-server closed before account/rateLimits/read completed'));
    pending = null;
  }
  function handle(msg) {
    if (msg.method === 'account/rateLimits/updated') {
      if (msg.params?.rateLimits) onRateLimits?.(msg.params.rateLimits, 'app_server');
      return true;
    }
    if (msg.method || !pending || msg.id !== pending.id) return false;
    if (msg.error || !msg.result?.rateLimits) {
      close(new Error(msg.error?.message || 'Invalid account/rateLimits/read response'));
    } else {
      clearTimeout(pending.timer);
      pending.resolve(msg.result.rateLimits);
      pending = null;
    }
    return true;
  }
  return { initialize, initialized, read, handle, close, write };
}

// One app-server process owns one turn. Handle acknowledgements synchronously
// because turn/completed can arrive in the very same stdout chunk as a steer.
function createAppServerTurn({ runStore, run, stdin, finish, previousContext, onRateLimits }) {
  const { runId, cwd, model, reasoningEffort, serviceTier, sandbox, resumedFromThreadId, prompt } = run;
  const profile = { cwd, model, serviceTier, approvalPolicy: 'never' };
  const emit = event => runStore.addEvent(runId, event);
  const items = itemStream(emit);
  const pending = new Map();
  let threadId, activeTurnId, usage = null;
  let nextId = 4;
  let step = 1;
  let compactedAt;

  const account = createAccountChannel(stdin, onRateLimits, () => nextId++);
  const { write } = account;
  function activate(id) {
    if (!id || activeTurnId) return;
    activeTurnId = id;
    emit({ kind: 'turn_started', data: {} });
    runStore.setRunSteerable(runId, true);
  }
  function response({ id, result, error }) {
    if (pending.has(id)) return pending.get(id)(error, result);
    if (id !== step || step > 3) return; // Ignore late replies to expired steers.
    if (error || !result) return finish('failed', null, error?.message || 'Invalid app-server response');
    step++;
    if (id === 1) {
      account.initialized();
      write(resumedFromThreadId
        ? { id: 2, method: 'thread/resume', params: { ...profile, sandbox, threadId: resumedFromThreadId, excludeTurns: true } }
        : { id: 2, method: 'thread/start', params: { ...profile, sandbox, ephemeral: !!run.ephemeral } });
    } else if (id === 2) {
      threadId = result.thread?.id || resumedFromThreadId;
      if (!threadId) return finish('failed', null, 'App-server did not return a thread ID');
      emit({ kind: 'thread_started', data: { threadId } });
      const sandboxPolicy = sandbox === 'read-only' ? { type: 'readOnly' } : { type: 'workspaceWrite', writableRoots: [cwd] };
      write({ id: 3, method: 'turn/start', params: { ...profile, threadId, input: [{ type: 'text', text: prompt }],
        effort: reasoningEffort, sandboxPolicy } });
    } else if (id === 3) activate(result.turn?.id);
  }

  function observeUsage({ total, last, modelContextWindow } = {}) {
    if (total) {
      usage = { input_tokens: total.inputTokens, cached_input_tokens: total.cachedInputTokens,
        output_tokens: total.outputTokens, reasoning_output_tokens: total.reasoningOutputTokens };
      runStore.updateRunUsage(runId, usage);
    }
    if (!last) return;
    const usedTokens = last.totalTokens ?? (last.inputTokens + last.outputTokens);
    const prior = runStore.getRun(runId).context || previousContext;
    const context = computeContextTelemetry({ ...prior, usedTokens, windowTokens: modelContextWindow,
      source: 'app_server', updatedAt: Date.now(), ...(compactedAt && {
        lastCompactedAt: compactedAt, compactionCount: (prior?.compactionCount || 0) + 1,
        beforeCompactTokens: prior?.usedTokens, afterCompactTokens: usedTokens,
      }) });
    if (context) {
      compactedAt = null;
      runStore.updateRunContext(runId, context);
    }
  }

  function onLine(line) {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return emit(systemLog(line)); }
    if (!msg || typeof msg !== 'object') return;
    if (account.handle(msg)) return;
    if (!msg.method) return response(msg);
    if (msg.id != null) {
      return write({ id: msg.id, error: { code: -32601, message: 'Interactive requests disabled under approvalPolicy=never' } });
    }
    const p = msg.params || {};
    if ((p.threadId && threadId && p.threadId !== threadId) || (activeTurnId && p.turnId && p.turnId !== activeTurnId)) return;
    if (msg.method === 'error' && !p.willRetry) return finish('failed', null, p.error?.message || p.message || 'App-server turn failed');
    if (!threadId) return;
    if (DELTAS.has(msg.method)) return items.delta(DELTAS.get(msg.method), p);
    switch (msg.method) {
      case 'turn/started':
        activate(p.turn?.id);
        break;
      case 'item/started':
      case 'item/completed': {
        const event = parseAppServerItem(p.item, msg.method === 'item/completed');
        if (event?.kind === 'command' && Number.isFinite(p.startedAtMs)) event.startedAt = p.startedAtMs;
        if (event?.kind === 'context_compaction' && event.status === 'completed') compactedAt = Date.now();
        items.item(event);
        break;
      }
      case 'thread/tokenUsage/updated':
        observeUsage(p.tokenUsage);
        break;
      case 'turn/completed': {
        if (activeTurnId && p.turn?.id && p.turn.id !== activeTurnId) return;
        items.close();
        emit({ kind: 'turn_completed', data: { usage } });
        if (p.turn?.status === 'completed') finish('completed', 0, null);
        else if (p.turn?.status === 'interrupted') finish('killed', null, 'Run was stopped');
        else finish('failed', null, p.turn?.error?.message || 'App-server turn failed');
        break;
      }
    }
  }

  function steer(text) {
    const id = nextId++;
    return new Promise(resolve => {
      const timer = setTimeout(() => reply(new Error('turn/steer timed out')), 10_000);
      function reply(error, result) {
        clearTimeout(timer);
        pending.delete(id);
        if (error || !result) return resolve({ steered: false, reason: 'STEER_REJECTED',
          error: error?.message || 'Invalid turn/steer response' });
        runStore.recordSteer(runId, text);
        resolve({ steered: true, turnId: result.turnId || activeTurnId });
      }
      pending.set(id, reply);
      try {
        write({ id, method: 'turn/steer', params: { threadId, expectedTurnId: activeTurnId,
          input: [{ type: 'text', text }], clientUserMessageId: randomUUID() } });
      } catch (error) { reply(error); }
    });
  }
  function interrupt() {
    if (activeTurnId) write({ id: nextId++, method: 'turn/interrupt', params: { threadId, turnId: activeTurnId } });
  }
  function close() {
    account.close();
    items.close();
    for (const reply of pending.values()) reply(new Error('Turn ended before steering was acknowledged'));
  }
  return { start: account.initialize, readRateLimits: account.read, onLine, steer, interrupt, close, canSteer: () => !!activeTurnId };
}

module.exports = { createAppServerTurn, createAccountChannel };
