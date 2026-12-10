'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { StringDecoder } = require('node:string_decoder');
const { truncateText, messageData, TEXT_LIMIT } = require('./event-parser');
const { externalRunId } = require('./run-store');
const { normalizeServiceTier } = require('./settings-store');

const CHUNK = 64 * 1024;
const SCAN_BUDGET = 8 * 1024 * 1024;
const MAX_EVENTS = 2000;
const MAX_LINE = 16 * 1024 * 1024;

function dayDirectory(root, date) {
  return path.join(root, String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'));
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

function applyRecord(state, record, mtime) {
  const p = record?.payload;
  if (!p || typeof p !== 'object') return false;
  const ts = Date.parse(record.timestamp) || mtime;
  if (record.type === 'session_meta' && !state.run) {
    const threadId = p.id || p.session_id;
    if (p.parent_thread_id != null || p.source?.subagent || typeof threadId !== 'string' || !threadId) {
      state.ignored = true;
      return false;
    }
    if (state.store.hasBridgeThread(threadId)) {
      state.ignored = true;
      return false;
    }
    state.execSource = p.source === 'exec' || (!p.source && p.originator === 'codex_exec');
    state.run = { source: 'external', externalReadOnly: true, runId: externalRunId(threadId), threadId,
      title: 'Codex CLI', cwd: p.cwd || '', mode: 'exec', model: '', reasoningEffort: '', serviceTier: '', sandbox: '',
      startedAt: Date.parse(p.timestamp) || ts, finishedAt: null, durationMs: 0, status: 'running',
      resumedFromThreadId: null, eventCount: 0, commandCount: 0, filesChanged: [],
      exitCode: null, usage: null, prompt: '', finalOutput: '', stderr: '', error: null };
    return true;
  }
  const run = state.run;
  if (!run) return false;
  if (record.type === 'turn_context') {
    setConfig(run, p);
    return true;
  }
  if (record.type === 'response_item' && p.type === 'configuration_update') {
    setConfig(run, p.reasoning || {});
    return true;
  }
  if (record.type !== 'event_msg') return false;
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
      return !!p.item && completeItem(state, p.item, ts);
    case 'token_count': {
      const usage = p.info?.total_token_usage;
      if (!usage) return false;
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

function readTail(file, state, stat, budget, buffer) {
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
        if (state.partial.length > MAX_LINE) {
          state.partial = '';
          state.discardLine = true;
        }
        if (i === lines.length - 1) break;
        let record;
        if (!state.discardLine) {
          try { record = JSON.parse(state.partial); } catch { /* Skip incomplete/corrupt records. */ }
        }
        state.partial = '';
        state.discardLine = false;
        if (record && applyRecord(state, record, stat.mtimeMs)) state.dirty = true;
        if (state.ignored) break;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return state.offset - start;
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
    intervalMs = 1000, idleIntervalMs = 15_000, staleMs = 600_000, now = Date.now }) {
    this.store = store;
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
      state = { store: this.store, ino: stat.ino, offset: 0, decoder: new StringDecoder('utf8'), partial: '', events: [] };
      this.files.set(file, state);
    }
    state.mtime = stat.mtimeMs;
    if (state.ignored) return 0;
    if (state.run && this.store.hasBridgeThread(state.run.threadId)) {
      this.store.removeExternal(state.run.runId);
      Object.assign(state, { published: false, run: null, events: [], partial: '', ignored: true });
      return 0;
    }
    let bytesRead = 0;
    if (state.offset < stat.size && budget > 0) {
      if (!restoreHistory(state)) return 0;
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
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const dirs = [dayDirectory(this.root, new Date(now)), dayDirectory(this.root, yesterday)];
    const watched = new Set();
    const files = new Set();
    for (const dir of dirs) {
      try {
        for (const name of fs.readdirSync(dir)) {
          if (/^rollout-.*\.jsonl$/i.test(name)) files.add(path.join(dir, name));
        }
      } catch { /* Missing/locked date directories are retried on the next poll. */ }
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
    const entries = [];
    const entriesSeen = new Set();
    for (const file of files) {
      try {
        const stat = fs.lstatSync(file);
        if (stat.isFile()) {
          entries.push([file, stat]);
          entriesSeen.add(file);
        }
      } catch { /* Rotated while listing. */ }
    }
    // Current writers take priority over yesterday's backlog. Bound synchronous I/O per pass.
    entries.sort((a, b) => b[1].mtimeMs - a[1].mtimeMs);
    let budget = SCAN_BUDGET;
    for (const [file, stat] of entries) {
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

module.exports = { ExternalSessionWatcher, writerIsActive };
