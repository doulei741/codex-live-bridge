'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { StringDecoder } = require('node:string_decoder');
const { truncateText, messageData, TEXT_LIMIT } = require('./event-parser');
const { externalRunId } = require('./run-store');
const { normalizeServiceTier, resolveModelContextWindow, readAvailableModels } = require('./settings-store');
const { computeContextTelemetry } = require('./usage');
const { normalizeRateLimits } = require('./quota-store');

const CHUNK = 64 * 1024;
const SCAN_BUDGET = 8 * 1024 * 1024;
const MAX_EVENTS = 2000;
const MAX_LINE = 16 * 1024 * 1024;

function dayDirectory(root, date) {
  return path.join(root, String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'));
}

function recentDirectories(root, now) {
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  return [dayDirectory(root, new Date(now)), dayDirectory(root, yesterday)];
}

function rolloutFiles(dirs) {
  const files = new Set();
  for (const dir of dirs) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (/^rollout-.*\.jsonl$/i.test(name)) files.add(path.join(dir, name));
      }
    } catch { /* Missing/locked date directories are retried on the next scan. */ }
  }
  return files;
}

// Current writers take priority over yesterday's backlog. A resumed rollout
// can be newer than its filename suggests.
function newestFirst(files, seen) {
  const entries = [];
  for (const file of files) {
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile()) {
        entries.push([file, stat]);
        seen?.add(file);
      }
    } catch { /* Rotated while listing. */ }
  }
  return entries.sort((a, b) => b[1].mtimeMs - a[1].mtimeMs);
}

// Codex takes an exclusive byte-range lock. A crashed writer may leave an empty,
// unlocked file behind. Probe read-only on Windows, where the OS enforces the lock.
function writerIsActive(codexHome, threadId, platform = process.platform) {
  if (platform !== 'win32' || !/^[\da-f-]{36}$/i.test(threadId)) return false;
  let fd;
  try {
    fd = fs.openSync(path.join(codexHome, 'thread-writer-locks', threadId + '.lock'), 'r');
    fs.readSync(fd, Buffer.alloc(1), 0, 1, 0);
    return false;
  } catch (error) {
    return error.code === 'EBUSY';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function textParts(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map(part => typeof part === 'string' ? part : part?.text || '').join('\n');
}

function messageText(item, types) {
  if (!Array.isArray(item.content)) return '';
  return truncateText(textParts(item.content.filter(part => types.includes(part?.type))));
}

function changedFiles(changes) {
  const entries = Array.isArray(changes) ? changes : Object.entries(changes || {}).map(
    ([file, value]) => ({ path: file, kind: value?.type, unified_diff: value?.unified_diff }));
  let diffBudget = TEXT_LIMIT;
  return entries.filter(change => typeof change?.path === 'string' && change.path)
    .map(({ path, kind, unified_diff }) => {
      const change = { path, kind: typeof kind === 'string' ? kind : 'update' };
      if (typeof unified_diff === 'string' && diffBudget >= 64) {
        change.unified_diff = truncateText(unified_diff, diffBudget);
        diffBudget -= change.unified_diff.length;
      }
      return change;
    });
}

function setConfig(run, config) {
  if (typeof config.cwd === 'string') run.cwd = config.cwd;
  if (typeof config.model === 'string') run.model = config.model;
  const effort = config.reasoning_effort || config.effort;
  if (typeof effort === 'string') run.reasoningEffort = effort;
  const tier = normalizeServiceTier(config.service_tier);
  if (tier && tier !== 'auto') run.serviceTier = tier;
  const sandbox = config.sandbox_policy || config.permission_profile;
  const type = typeof sandbox === 'string' ? sandbox : sandbox?.type;
  if (type) run.sandbox = type;
}

function append(state, ts, kind, data, attrs = {}) {
  state.events.push({ seq: ++state.run.eventCount, ts, kind, data, ...attrs });
  if (state.events.length > MAX_EVENTS) state.events.shift();
}

function completeItem(state, item, ts) {
  const run = state.run;
  const attrs = { status: item.status === 'failed' ? 'failed' : 'completed' };
  if (typeof item.id === 'string') attrs.itemId = item.id;
  switch (item.type) {
    case 'UserMessage': {
      const prompt = messageText(item, ['text', 'input_text']);
      if (!prompt.trim()) return false;
      run.prompt = prompt;
      run.title = prompt.trim().split(/\r?\n/, 1)[0].trim().slice(0, 100);
      break;
    }
    case 'AgentMessage': {
      const data = messageData(messageText(item, ['Text', 'text', 'output_text']), item.phase);
      if (data.phase !== 'commentary') run.finalOutput = data.text;
      append(state, ts, 'agent_message', data, attrs);
      break;
    }
    case 'CommandExecution': {
      const command = Array.isArray(item.command) ? item.command.join(' ') : item.command || '';
      if (Number.isFinite(item.started_at_ms)) {
        attrs.startedAt = item.started_at_ms;
        if (Number.isFinite(item.completed_at_ms)) attrs.durationMs = Math.max(0, item.completed_at_ms - attrs.startedAt);
      } else if (Number.isFinite(item.duration?.secs)) {
        attrs.durationMs = Math.max(0, Math.round(item.duration.secs * 1000 + (item.duration.nanos || 0) / 1e6));
        attrs.startedAt = ts - attrs.durationMs;
      }
      if (item.exit_code != null && item.exit_code !== 0) attrs.status = 'failed';
      append(state, ts, 'command', { command: truncateText(command), output: truncateText(item.aggregated_output || ''),
        exitCode: item.exit_code ?? null }, attrs);
      run.commandCount++;
      break;
    }
    case 'FileChange': {
      const changes = changedFiles(item.changes);
      const files = new Map(run.filesChanged.map(change => [change.path, change]));
      for (const { path, kind } of changes) files.set(path, { path, kind });
      run.filesChanged = [...files.values()];
      append(state, ts, 'file_change', { changes }, attrs);
      break;
    }
    case 'Reasoning': {
      const text = truncateText(textParts(item.summary_text) || textParts(item.raw_content));
      append(state, ts, 'reasoning', { text }, attrs);
      break;
    }
    case 'SubAgentActivity':
      append(state, ts, 'tool_call', { server: 'subagent', tool: item.kind || 'activity',
        result: truncateText([item.agent_path, item.model, item.reasoning_effort].filter(Boolean).join(' · '), 512) }, attrs);
      break;
    case 'Extension':
      if (item.kind === 'web.search') append(state, ts, 'web_search', { query: truncateText(item.query || '') }, attrs);
      else append(state, ts, 'tool_call', { server: 'extension', tool: item.kind || 'extension' }, attrs);
      break;
    case 'ImageView':
      append(state, ts, 'tool_call', { server: 'codex', tool: 'image_view', result: truncateText(item.path || '') }, attrs);
      break;
    default: return false;
  }
  return true;
}

// The same observer is used while polling, immediately before finishing a turn,
// and in MCP refreshes. Only last_token_usage describes the current context.
function observeContext(state, type, p, ts) {
  if (type === 'turn_context' || (type === 'event_msg' && p.type === 'task_started')) {
    if (p.type === 'task_started' || (p.turn_id && p.turn_id !== state.turnId)) state.awaitingCompactUsage = false;
    state.turnId = p.turn_id ?? (p.type === 'task_started' ? null : state.turnId);
    if (type === 'turn_context' && typeof p.model === 'string') state.model = p.model;
  }
  if (type === 'event_msg' && p.type === 'token_count') {
    const info = p.info;
    const last = info?.last_token_usage;
    if (!last) return false;
    const usedTokens = last.total_tokens ?? ((last.input_tokens ?? 0) + (last.output_tokens ?? 0));
    if (last.total_tokens == null && last.input_tokens == null && last.output_tokens == null) return false;
    const windowTokens = info.model_context_window ?? resolveModelContextWindow(state.model || state.run?.model,
      state.availableModels ?? readAvailableModels(state.codexHome))?.effectiveContextWindow;
    const context = computeContextTelemetry({ usedTokens, windowTokens, compactionCount: state.compactionCount,
      afterCompactTokens: state.awaitingCompactUsage ? usedTokens : state.context?.afterCompactTokens,
      lastCompactedAt: state.lastCompactedAt, updatedAt: ts });
    if (!context) return false;
    state.awaitingCompactUsage = false;
    state.context = context;
    return true;
  }
  const isItem = type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'ContextCompaction';
  if (type !== 'compacted' && !isItem) return false;
  const turnId = p.turn_id ?? state.turnId;
  const itemId = p.item?.id ?? p.id;
  const last = state.marker;
  const sameTurn = turnId && turnId === last?.turnId;
  const nearby = (!turnId || !last?.turnId || sameTurn) && Math.abs(ts - last?.ts) <= 1000;
  if (last && ((itemId && itemId === last.itemId) ||
    (!last.paired && isItem !== last.isItem && (sameTurn || nearby)))) {
    state.marker = { ...last, paired: true, itemId: itemId ?? last.itemId };
    return false;
  }
  state.marker = { turnId, itemId, isItem, ts };
  state.compactionCount = (state.compactionCount ?? 0) + 1;
  state.lastCompactedAt = ts;
  // A marker updates history, but the current sample still predates the compaction.
  state.awaitingCompactUsage = true;
  if (state.context) state.context = computeContextTelemetry({ ...state.context,
    compactionCount: state.compactionCount, lastCompactedAt: ts, afterCompactTokens: null });
  if (state.included && !state.bridgeTelemetryOnly) {
    append(state, ts, 'context_compaction', {}, { status: 'completed', ...(itemId && { itemId }) });
  }
  return true;
}

function applyRecord(state, record, mtime) {
  const p = record?.payload || {};
  const timestamp = Date.parse(record.timestamp);
  const ts = Number.isFinite(timestamp) ? timestamp : mtime;
  if (record.type === 'session_meta' && !state.threadId) {
    const threadId = p.id || p.session_id;
    if (p.parent_thread_id != null || p.source?.subagent || typeof threadId !== 'string' || !threadId) {
      state.ignored = true;
      return false;
    }
    state.threadId = threadId;
    if (state.store.hasBridgeThread(threadId)) {
      state.bridgeTelemetryOnly = true;
      state.model = state.store.findLatestRunByThread(threadId)?.model;
      return false;
    }
    state.execSource = p.source === 'exec' || (!p.source && p.originator === 'codex_exec');
    state.run = { source: 'external', externalReadOnly: true, runId: externalRunId(threadId), threadId,
      title: 'Codex CLI', cwd: p.cwd || '', mode: 'exec', model: '', reasoningEffort: '', serviceTier: '', sandbox: '',
      startedAt: Date.parse(p.timestamp) || ts, finishedAt: null, durationMs: 0, status: 'running',
      resumedFromThreadId: null, eventCount: 0, commandCount: 0, filesChanged: [],
      exitCode: null, usage: null, context: null, prompt: '', finalOutput: '', stderr: '', error: null };
    return true;
  }
  if (record.type === 'event_msg' && p.type === 'token_count' && p.rate_limits) {
    state.onRateLimits?.(p.rate_limits, 'rollout', ts);
  }
  if (state.bridgeTelemetryOnly) return observeContext(state, record.type, p, ts);
  const run = state.run;
  if (!run) return false;
  const observed = observeContext(state, record.type, p, ts);
  if (observed) run.context = state.context ?? null;
  if (record.type === 'turn_context') {
    setConfig(run, p);
    return true;
  }
  if (record.type === 'response_item' && p.type === 'configuration_update') {
    setConfig(run, p.reasoning || {});
    return true;
  }
  if (record.type !== 'event_msg') return observed;
  if (p.type === 'thread_settings_applied') {
    setConfig(run, p.thread_settings || {});
    return true;
  }
  if (p.type === 'task_started') {
    const trigger = p.turn_attribution?.turn_trigger;
    state.included = state.execSource || trigger === 'exec';
    if (!state.included) return true;
    run.turnTrigger = trigger || 'exec';
    Object.assign(run, { status: 'running', finishedAt: null, durationMs: 0, error: null,
      prompt: '', title: 'Codex CLI', finalOutput: '' });
    append(state, ts, 'turn_started', {});
    return true;
  }
  if (!state.included) return false;
  switch (p.type) {
    case 'item_completed':
      return observed || (!!p.item && completeItem(state, p.item, ts));
    case 'token_count': {
      const usage = p.info?.total_token_usage;
      if (!usage) return observed;
      run.usage = {};
      for (const key of ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens']) {
        if (Number.isSafeInteger(usage[key])) run.usage[key] = usage[key];
      }
      return true;
    }
    case 'turn_complete':
    case 'task_complete':
    case 'turn_aborted': {
      const status = p.type !== 'turn_aborted' ? 'completed' : p.reason === 'interrupted' ? 'killed' : 'failed';
      const durationMs = Math.max(0, ts - run.startedAt);
      Object.assign(run, { status, finishedAt: ts, durationMs, error: status === 'failed' ? p.reason || 'Turn aborted' : null });
      append(state, ts, 'run_finished', { status, durationMs, error: run.error }, { status });
      return true;
    }
    default: return false;
  }
}

const ENVELOPE = /^\s*\{\s*(?:"timestamp"\s*:\s*"([^"]*)"\s*,\s*)?"type"\s*:\s*"([^"]+)"/;
const CONTEXT_TYPES = new Set(['event_msg', 'turn_context', 'compacted']);

// Filter common envelopes without decoding transcripts and tool output.
// For nonstandard key order, defer to the regular JSON parser.
function parseRecord(line, telemetryOnly) {
  if (telemetryOnly) {
    const type = ENVELOPE.exec(line)?.[2];
    if (type && !CONTEXT_TYPES.has(type)) return null;
    if (type === 'event_msg' && !/"(?:token_count|task_started|ContextCompaction)"/.test(line)) return null;
  }
  try { return JSON.parse(line); } catch { return null; }
}

function readTail(file, state, stat, budget, buffer, apply = applyRecord) {
  const fd = fs.openSync(file, 'r');
  const start = state.offset;
  try {
    while (state.offset < stat.size && state.offset - start < budget && !state.ignored) {
      const length = Math.min(buffer.length, stat.size - state.offset, budget - (state.offset - start));
      const count = fs.readSync(fd, buffer, 0, length, state.offset);
      if (!count) break;
      state.offset += count;
      const lines = state.decoder.write(buffer.subarray(0, count)).split('\n');
      for (let i = 0; i < lines.length; i++) {
        const part = lines[i];
        if (!state.discardLine) state.partial += part;
        if (!state.checkedHeader && state.partial.length >= CHUNK) {
          state.checkedHeader = true;
          const header = ENVELOPE.exec(state.partial.slice(0, 512));
          if (header?.[2] === 'compacted') {
            // Replacement history can exceed even MAX_LINE. Only its envelope
            // and the enclosing turn identify this compaction.
            state.markerRecord = { type: 'compacted', timestamp: header[1] };
          }
          if (state.markerRecord || (state.bridgeTelemetryOnly && header && !CONTEXT_TYPES.has(header[2]))) {
            state.discardLine = true;
            state.partial = '';
          }
        }
        if (state.partial.length > MAX_LINE) {
          state.partial = '';
          state.discardLine = true;
        }
        if (i === lines.length - 1) break;
        const record = state.markerRecord || (!state.discardLine && parseRecord(state.partial, state.bridgeTelemetryOnly));
        state.partial = '';
        state.discardLine = false;
        state.checkedHeader = false;
        state.markerRecord = null;
        if (record && apply(state, record, stat.mtimeMs)) state.dirty = true;
        if (state.ignored) break;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return state.offset - start;
}

// Cold start only. Inspect bounded tails even if the latest file has no quota yet.
function readLatestRolloutQuota({ codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
  now = Date.now } = {}) {
  const root = path.join(codexHome, 'sessions');
  const dirs = recentDirectories(root, typeof now === 'function' ? now() : now);
  const entries = newestFirst(rolloutFiles(dirs));
  let buffer;
  for (const [file, { size, mtimeMs }] of entries.slice(0, 3)) {
    if (!size) continue;
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      buffer ??= Buffer.allocUnsafe(CHUNK);
      const length = Math.min(size, CHUNK);
      const count = fs.readSync(fd, buffer, 0, length, size - length);
      // Decode only matching records, never an entire command transcript.
      const tail = buffer.subarray(0, count);
      let end = tail.length;
      while (end > 0) {
        const at = tail.lastIndexOf('"rate_limits"', end - 1);
        if (at < 0) break;
        const start = tail.lastIndexOf(10, at) + 1;
        const newline = tail.indexOf(10, at);
        const record = parseRecord(tail.toString('utf8', start, newline < 0 ? end : newline), true);
        end = start - 1;
        if (record?.type !== 'event_msg' || record.payload?.type !== 'token_count') continue;
        const timestamp = Date.parse(record.timestamp);
        const quota = normalizeRateLimits(record.payload.rate_limits, {
          updatedAt: Number.isFinite(timestamp) ? timestamp : mtimeMs,
        });
        if (quota) return quota;
      }
    } catch { /* Try the next candidate if a file disappears. */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return null;
}

const recentReads = new Map();
function readThreadRolloutContext(threadId, { codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
  model, availableModels, now = Date.now } = {}) {
  if (typeof threadId !== 'string' || !threadId || /[\\/\x00-\x1f]/.test(threadId)) return null;
  const root = path.join(codexHome, 'sessions');
  const day = new Date(typeof now === 'function' ? now() : now);
  const suffix = '-' + threadId + '.jsonl';
  for (let i = 0; i <= 14; i++, day.setDate(day.getDate() - 1)) {
    const dir = dayDirectory(root, day);
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    const name = names.filter(n => n.startsWith('rollout-') && n.endsWith(suffix)).sort().at(-1);
    if (!name) continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) continue;
      let state = recentReads.get(file);
      if (!state || state.ino !== stat.ino || state.offset > stat.size ||
          (state.offset === stat.size && state.mtime !== stat.mtimeMs) ||
          state.initialModel !== model || state.availableModels !== availableModels) {
        state = { codexHome, model, initialModel: model, availableModels, bridgeTelemetryOnly: true,
          ino: stat.ino, offset: 0, partial: '', decoder: new StringDecoder('utf8') };
      }
      const observe = (s, record, mtime) => {
        const ts = Date.parse(record?.timestamp);
        return record && observeContext(s, record.type, record.payload || {}, Number.isFinite(ts) ? ts : mtime);
      };
      if (state.offset < stat.size) readTail(file, state, stat, stat.size, Buffer.allocUnsafe(CHUNK), observe);
      state.mtime = stat.mtimeMs;
      recentReads.delete(file);
      recentReads.set(file, state);
      if (recentReads.size > 32) recentReads.delete(recentReads.keys().next().value);
      // Accept a complete final JSON object even if the writer has not added a
      // newline yet. The cached cursor applies it just once on the next append.
      const snapshot = { ...state };
      if (state.partial && !state.discardLine) observe(snapshot, parseRecord(state.partial, true), stat.mtimeMs);
      return snapshot.context ? { ...snapshot.context } : null;
    } catch {
      recentReads.delete(file);
    }
  }
  return null;
}

// Rehydrate terminal snapshots on demand. The store applies history retention;
// subsequent appends can continue even after an older timeline has been evicted.
function restoreHistory(state) {
  if (state.events) return true;
  const { runId } = state.run;
  const retained = state.store.getRun(runId);
  if (retained) {
    if (retained.eventCount !== state.run.eventCount) {
      // A peer already parsed a different length of this rollout. Restart
      // from its source before appending to avoid duplicated or skipped items.
      state.replay = true;
      return false;
    }
    // A stale failure is a view of the writer. Preserve its last observed rollout
    // lifecycle so that later output or a newly-held lock can revive the turn.
    const { status, finishedAt, durationMs } = state.run;
    state.run = { ...retained, status, finishedAt, durationMs,
      error: status === 'running' ? null : retained.error };
  }
  state.events = state.store.getEvents(runId, 0, MAX_EVENTS).events;
  return true;
}

class ExternalSessionWatcher {
  constructor({ store, codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    intervalMs = 1000, idleIntervalMs = 15_000, staleMs = 600_000, now = Date.now, availableModels, onRateLimits }) {
    this.store = store;
    this.codexHome = codexHome;
    this.availableModels = availableModels;
    this.onRateLimits = onRateLimits;
    this.root = path.join(codexHome, 'sessions');
    this.intervalMs = intervalMs;
    this.idleIntervalMs = idleIntervalMs;
    this.staleMs = staleMs;
    this.now = now;
    this.lastActivity = now();
    this.files = new Map();
    this.watchers = new Map();
    this.buffer = Buffer.allocUnsafe(CHUNK);
  }

  start() {
    if (this.timer || this.closed) return;
    this.setIntervalMs(this.intervalMs);
    this.scan();
  }

  setIntervalMs(delay) {
    if (this.timer && this.scanInterval === delay) return;
    clearInterval(this.timer);
    this.scanInterval = delay;
    this.timer = setInterval(() => this.scan(), delay);
    this.timer.unref();
  }

  markClientActive() {
    if (this.closed) return;
    this.lastActivity = this.now();
    if (this.timer && this.scanInterval !== this.intervalMs) {
      this.setIntervalMs(this.intervalMs);
      this.scan();
    }
  }

  watchDirectory(dir) {
    if (!this.timer || this.watchers.has(dir)) return;
    const watcher = fs.watch(dir, { persistent: false }, () => {
      if (this.debounce || this.closed) return;
      this.lastActivity = this.now();
      this.setIntervalMs(this.intervalMs);
      this.debounce = setTimeout(() => { this.debounce = null; this.scan(); }, 80);
      this.debounce.unref();
    });
    watcher.on('error', () => {
      watcher.close();
      this.watchers.delete(dir);
    });
    this.watchers.set(dir, watcher);
  }

  publish(state, now) {
    if (state.bridgeTelemetryOnly) {
      if (state.dirty && state.context) this.store.updateThreadContext(state.threadId, state.context);
      state.dirty = false;
      return;
    }
    const run = state.run;
    if (!run) return;
    if (!state.included) {
      if (state.published) this.store.removeExternal(run.runId);
      state.published = false;
      return;
    }
    const stale = run.status === 'running' && now - state.mtime > this.staleMs &&
      !writerIsActive(path.dirname(this.root), run.threadId);
    if (state.dirty || state.stale !== stale) {
      if (!restoreHistory(state)) return;
      const detail = stale ? { ...state.run, status: 'failed', error: 'External CLI stopped reporting activity',
        finishedAt: state.mtime, durationMs: Math.max(0, state.mtime - run.startedAt) } : state.run;
      this.store.upsertExternal(detail, state.events, { mtime: state.mtime, offset: state.offset });
      state.dirty = false;
      state.stale = stale;
      state.published = true;
    }
    if (state.events && (stale || run.status !== 'running')) {
      state.events = null;
      state.run = { ...state.run, title: 'Codex CLI', prompt: '', finalOutput: '', stderr: '', error: null, filesChanged: [] };
    }
  }

  scanFile(file, stat, budget, now) {
    let state = this.files.get(file);
    if (!state || state.replay || stat.ino !== state.ino || stat.size < state.offset) {
      if (state?.published && !state.replay) this.store.removeExternal(state.run.runId);
      state = { store: this.store, codexHome: this.codexHome, availableModels: this.availableModels,
        onRateLimits: this.onRateLimits,
        ino: stat.ino, offset: 0, decoder: new StringDecoder('utf8'), partial: '', events: [] };
      this.files.set(file, state);
    }
    state.mtime = stat.mtimeMs;
    if (state.ignored) return 0;
    if (state.run && this.store.hasBridgeThread(state.run.threadId)) {
      // An in-flight resume has not yet confirmed that this is its actual thread.
      if (!this.store.findLatestRunByThread(state.threadId)?.threadId) return 0;
      this.store.removeExternal(state.run.runId);
      Object.assign(state, { model: state.model || state.run.model, published: false, run: null,
        events: null, bridgeTelemetryOnly: true, dirty: true });
    }
    let bytesRead = 0;
    if (state.offset < stat.size && budget > 0) {
      if (!state.bridgeTelemetryOnly && !restoreHistory(state)) return 0;
      try { bytesRead = readTail(file, state, stat, budget, this.buffer); }
      catch (error) {
        if (!error.code) throw error;
        return 0;
      }
    }
    // Reaching the tail is required before announcing a new run as active.
    if (state.offset === stat.size) this.publish(state, now);
    return bytesRead;
  }

  scan() {
    if (this.closed) return;
    const now = this.now();
    const dirs = recentDirectories(this.root, now);
    const watched = new Set();
    const files = rolloutFiles(dirs);
    for (const dir of dirs) {
      // Before today's directory exists, watch its nearest available ancestor
      // so the first run after midnight can wake an idle monitor promptly.
      if (this.timer) {
        for (let candidate = dir; ; candidate = path.dirname(candidate)) {
          try {
            this.watchDirectory(candidate);
            watched.add(candidate);
            break;
          } catch { /* Try the parent within the Codex home. */ }
          if (candidate === path.dirname(this.root)) break;
        }
      }
    }
    for (const [dir, watcher] of this.watchers) {
      if (!watched.has(dir)) { watcher.close(); this.watchers.delete(dir); }
    }
    for (const [file, state] of this.files) {
      if (dirs.includes(path.dirname(file))) continue;
      if (state.published && state.run.status === 'running' && !state.stale) files.add(file);
      else this.files.delete(file);
    }
    const entriesSeen = new Set();
    let budget = SCAN_BUDGET;
    for (const [file, stat] of newestFirst(files, entriesSeen)) {
      budget -= this.scanFile(file, stat, budget, now);
    }
    // A missing rollout cannot keep its last running snapshot alive indefinitely.
    for (const [file, state] of this.files) {
      if (!entriesSeen.has(file) && now - state.mtime > this.staleMs) {
        if (state.published && state.run.status === 'running') this.store.removeExternal(state.run.runId);
        this.files.delete(file);
      }
    }
    if (this.timer) {
      let active = now - this.lastActivity <= 30_000;
      if (!active) {
        for (const state of this.files.values()) {
          if (state.published && !state.stale && state.run?.status === 'running') { active = true; break; }
        }
      }
      this.setIntervalMs(active ? this.intervalMs : this.idleIntervalMs);
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.debounce);
    this.timer = this.debounce = null;
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.files.clear();
  }
}

module.exports = { ExternalSessionWatcher, writerIsActive, readThreadRolloutContext, readLatestRolloutQuota };
