'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { extractChangedFiles, truncateText } = require('./event-parser');
const { FILE_LOCK_ERRORS, publishSnapshot, retryFileLock } = require('./atomic-json');
const { withWriteLock, resolveModelContextWindow } = require('./settings-store');
const { computeContextTelemetry, reconcileRolloutContext, shouldRecommendHandoff } = require('./usage');
const { normalizeWorkspacePath } = require('./workspace-key');

const MAX_EVENTS = 2_000;
const MAX_RUNS = 50;
const HOT_RUN_CACHE_SIZE = 6;
const THREAD_DIALOGUE_BYTES = 220 * 1024;
const TURN_TEXT_BYTES = 12 * 1024;
// Three 40-character fields, even if each character needs six JSON bytes.
const MIN_TEXT_BYTES = 768;
const ACTIVITY = { agent_message: 'GPT 回复中', reasoning: '思考中', file_change: '更新文件',
  turn_started: '开始执行', run_started: '启动 Codex', context_compaction: '压缩上下文中', user_steer: '收到用户实时指令' };
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'killed', 'timed_out']);
const SNAPSHOT_NAME = /^([\da-f-]{36}|ext-[\w-]{1,128})\.json(?:\.([\da-f-]{36})\.tmp)?$/i;

function externalRunId(threadId) {
  // Rollout metadata is external input. Keep its identifier inside a single filename.
  const key = /^[\w-]{1,128}$/.test(threadId) ? threadId : createHash('sha256').update(threadId).digest('hex');
  return 'ext-' + key;
}

function activityPreview(event) {
  const data = event?.data;
  const text = event?.kind === 'command' ? data?.command : event?.kind === 'tool_call' ? data?.tool
    : event?.kind === 'web_search' ? data?.query : ACTIVITY[event?.kind];
  return text && String(text).slice(0, 120).split(/\r?\n/, 1)[0];
}

function summarize(run) {
  const { prompt, finalOutput, stderr, error, ...summary } = run;
  return summary;
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

// Measure escaped JSON, not UTF-16 length. Short fields stay intact when a
// single large field needs clipping. truncateText keeps surrogate pairs whole.
function dialogueText(run, budget = TURN_TEXT_BYTES) {
  let limit = Math.min(budget, TURN_TEXT_BYTES);
  for (;;) {
    const text = {
      prompt: truncateText(run.prompt ?? '', limit),
      finalOutput: truncateText(run.finalOutput ?? '', limit),
      error: run.error == null ? null : truncateText(run.error, limit),
    };
    const bytes = jsonBytes(text);
    if (bytes <= budget || limit <= 40) return text;
    limit = Math.max(40, Math.floor(limit * Math.min(.9, budget / bytes)));
  }
}

function dialogue(run, budget) {
  const { runId, steeredMessages, filesChanged, usage, context, durationMs, status,
    eventCount, commandCount, mode, trigger, model, reasoningEffort, serviceTier,
    threadId, resumedFromThreadId, startedAt, finishedAt } = run;
  let meta = { runId, steeredMessages, filesChanged, usage, context, durationMs, status,
    eventCount, commandCount, mode, trigger, model, reasoningEffort, serviceTier,
    threadId, resumedFromThreadId, startedAt, finishedAt };
  // The summaries already carry these collections. Keep only complete entries
  // in an oversized preview so even a huge patch cannot crowd out other turns.
  let metaBytes = jsonBytes(meta);
  if (metaBytes > budget - MIN_TEXT_BYTES) {
    for (const key of ['steeredMessages', 'filesChanged']) {
      let remaining = Math.floor(budget / 4);
      const end = meta[key].findIndex(item => (remaining -= jsonBytes(item) + 1) < 0);
      if (end !== -1) meta[key].length = end;
    }
    metaBytes = jsonBytes(meta);
    if (metaBytes > budget - MIN_TEXT_BYTES) {
      meta = { runId };
      metaBytes = jsonBytes(meta);
    }
  }
  const text = dialogueText(run, Math.min(TURN_TEXT_BYTES, budget - metaBytes));
  return { ...meta, ...text };
}

function queueKey(run) {
  return run.threadId || run.resumedFromThreadId || 'run:' + run.runId;
}

function snapshotStamp(stat) {
  return [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('/');
}

// Published bridge JSON places run metadata before the events array. Inspect
// just that prefix for large cold histories. Staged snapshots, active runs and
// unfamiliar layouts still take the full validation and recovery path.
function coldHeader(file, size, buffer) {
  const fd = fs.openSync(file, 'r');
  try {
    const max = Math.min(size - 1, buffer.length);
    let offset = 0;
    while (offset < max) {
      const n = fs.readSync(fd, buffer, offset, Math.min(8192, max - offset), offset);
      if (!n) break;
      offset += n;
      const prefix = buffer.subarray(0, offset);
      const end = prefix.indexOf(',"events":[', Math.max(0, offset - n - 10));
      if (end < 0) continue;
      let saved;
      try { saved = JSON.parse(prefix.toString('utf8', 0, end) + '}'); }
      catch { break; }
      if (!TERMINAL_STATUSES.has(saved.run?.status)) break;
      if (fs.readSync(fd, buffer, 0, 2, size - 2) !== 2 ||
          ![']}', '}}'].includes(buffer.toString('utf8', 0, 2))) break;
      return saved;
    }
  } finally { fs.closeSync(fd); }
}

function ownerGone(pid, lastWrite) {
  // Older snapshots have no owner PID. Allow a quiet legacy bridge a grace period.
  if (!Number.isSafeInteger(pid) || pid <= 0) return Date.now() - lastWrite > 600_000;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function newEntry(run, events) {
  return {
    run, events, commandIds: new Set(), itemStarts: new Map(), waiters: new Set(),
    staged: new Set(),
  };
}

function timeItem(event, starts) {
  if (!event?.itemId) return;
  const start = starts.get(event.itemId);
  event.startedAt ??= start ?? event.ts;
  if (TERMINAL_STATUSES.has(event.status)) {
    // Some CLI items arrive only upon completion. Their elapsed time is unknown.
    if (event.durationMs === undefined) {
      event.durationMs = start === undefined ? null : Math.max(0, event.ts - start);
    }
    starts.delete(event.itemId);
  } else {
    starts.set(event.itemId, event.startedAt);
    event.durationMs ??= Math.max(0, event.ts - event.startedAt);
  }
}

class RunStore {
  #runs = new Map();
  #queues = new Map();
  #finishedListeners = new Set();
  #hot = new Set();
  #runsDir;
  #changeWaiters = new Map();

  #fileStamps = new Map();
  #syncTimer;
  #directoryWatcher;
  #pendingSync;
  #closed = false;

  constructor({ dataDir, syncIntervalMs = 750, availableModels } = {}) {
    this.dataDir = dataDir;
    this.availableModels = availableModels;
    if (!dataDir) return;
    this.#runsDir = path.join(dataDir, 'runs');
    fs.mkdirSync(this.#runsDir, { recursive: true });
    this.sync();
    this.#syncTimer = setInterval(() => this.sync(), syncIntervalMs);
    this.#syncTimer.unref();
    try {
      this.#directoryWatcher = fs.watch(this.#runsDir, { persistent: false }, (_, file) => {
        if (file && (!SNAPSHOT_NAME.test(file) || this.#runs.get(file.split('.')[0])?.owned)) return;
        if (!this.#pendingSync) {
          this.#pendingSync = setTimeout(() => {
            this.#pendingSync = undefined;
            this.sync();
          }, 25);
          this.#pendingSync.unref();
        }
      });
      this.#directoryWatcher.on('error', () => this.#directoryWatcher.close());
    } catch { /* Periodic reconciliation also handles unavailable directory watches. */ }
  }

  sync() {
    if (!this.#runsDir) return;
    let files;
    try {
      files = fs.readdirSync(this.#runsDir);
    } catch (error) {
      if (error.code === 'ENOENT' || FILE_LOCK_ERRORS.has(error.code)) return;
      throw error;
    }
    const present = new Set();
    const seenPaths = new Set();
    let headerBuffer;
    let changed = false;
    // Resolve ownership before importing external history, regardless of the
    // directory enumeration order returned by the filesystem.
    files.sort((a, b) => Number(a.startsWith('ext-')) - Number(b.startsWith('ext-')));
    for (const file of files) {
      const match = SNAPSHOT_NAME.exec(file);
      if (!match) continue;
      const id = match[1];
      present.add(id);
      const existing = this.#runs.get(id);
      if (existing?.owned || existing?.writeFailed || (existing?.run.source === 'external' &&
        existing.run.status === 'running' && !this.hasBridgeThread(existing.run.threadId))) continue;
      const filePath = path.join(this.#runsDir, file);
      seenPaths.add(filePath);
      let saved, stat, stamp;
      try {
        stat = fs.statSync(filePath);
        if (!stat.isFile()) continue;
        stamp = snapshotStamp(stat);
        if (this.#fileStamps.get(filePath) === stamp) continue;
        if (stat.size > 8192 && !match[2] && !this.#hot.has(existing) && !existing?.waiters.size) {
          headerBuffer ??= Buffer.allocUnsafe(256 * 1024);
          saved = coldHeader(filePath, stat.size, headerBuffer);
        }
        if (!saved) {
          saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          if (!Array.isArray(saved?.events)) continue;
        }
      } catch (error) {
        if (error instanceof SyntaxError || error.code === 'ENOENT' || FILE_LOCK_ERRORS.has(error.code)) continue;
        throw error;
      }
      if (saved?.run?.runId !== id
          || !Array.isArray(saved.run.filesChanged) || !Number.isSafeInteger(saved.run.eventCount)) continue;
      this.#fileStamps.set(filePath, stamp);
      const external = id.startsWith('ext-');
      if (external && saved.run.source !== 'external') continue;
      if (external && this.hasBridgeThread(saved.run.threadId, saved.run)) {
        // A peer may have replaced our in-memory mirror with a genuine
        // predecessor. Only remove the exact file version classified here.
        const target = path.join(this.#runsDir, id + '.json');
        try {
          withWriteLock(target, () => {
            const current = fs.statSync(filePath, { throwIfNoEntry: false });
            if (current && snapshotStamp(current) === stamp) fs.unlinkSync(filePath);
          });
        } catch { this.#fileStamps.delete(filePath); }
        continue;
      }
      const entry = existing || newEntry(saved.run, []);
      if (match[2]) entry.staged.add(filePath);
      // A rename can leave a newer complete snapshot staged beside its older target.
      if (existing && saved.run.eventCount < existing.run.eventCount) continue;
      entry.run = { conversationId: null, conversationTitle: null, context: null, ...saved.run,
        source: external ? 'external' : 'bridge', resumedFromThreadId: saved.run.resumedFromThreadId ?? null };
      entry.recovered = false;
      entry.events = saved.events?.slice(-MAX_EVENTS) ?? null;
      if (entry.run.status === 'running' || entry.waiters.size || this.#hot.has(entry)) {
        for (const event of entry.events) timeItem(event, entry.itemStarts);
      }
      entry.itemStarts.clear();
      entry.ownerPid = saved.ownerPid;
      entry.lastWrite = stat.mtimeMs;
      entry.currentSnapshot = filePath;
      entry.savedCount = entry.run.eventCount;
      this.#runs.set(id, entry);
      if (!external) this.#reconcileBridge(entry.run);
      if (entry.run.status !== 'running') {
        this.#settleRun(entry);
        if (!this.#hot.has(entry)) this.#cool(entry);
      } else {
        this.#hot.delete(entry);
      }
      changed = true;
    }
    for (const file of this.#fileStamps.keys()) {
      if (!seenPaths.has(file)) this.#fileStamps.delete(file);
    }
    for (const [id, entry] of this.#runs) {
      if (entry.writeFailed || entry.run.source === 'external' && entry.run.status === 'running') continue;
      if (!present.has(id) && (!entry.owned || entry.run.status !== 'running')) {
        this.#forget(entry);
        changed = true;
      } else if (entry.run.source === 'bridge' && !entry.owned && entry.run.status === 'running' && ownerGone(entry.ownerPid, entry.lastWrite)) {
        // A legacy owner can still resume writing after the grace period. Its next
        // snapshot will replace our in-memory recovery. Never write to its file.
        if (!entry.ownerPid) {
          entry.run.status = 'failed';
          entry.run.finishedAt = entry.lastWrite;
          entry.run.durationMs = Math.max(0, entry.lastWrite - entry.run.startedAt);
          entry.run.error = 'Bridge server restarted while run was in progress';
          entry.recovered = true;
          this.#settleRun(entry);
          this.#cool(entry);
          changed = true;
        } else {
          entry.owned = true;
          this.finishRun(id, { status: 'failed', error: 'Bridge server restarted while run was in progress' });
        }
      }
    }
    if (changed) {
      this.#prune();
      this.#prune('external');
      this.notifyChange();
    }
  }

  close() {
    this.#closed = true;
    this.#finishedListeners.clear();
    this.#directoryWatcher?.close();
    clearTimeout(this.#pendingSync);
    clearInterval(this.#syncTimer);
    for (const entry of this.#runs.values()) {
      if (entry.flushTimer || entry.writeFailed) this.#persist(entry);
      this.#settleRun(entry);
    }
    this.notifyChange();
  }

  #settleRun(entry) {
    if (entry.waiters.size) {
      const detail = this.#detail(entry);
      for (const notify of entry.waiters) notify(detail);
    }
  }

  #forget(entry) {
    clearTimeout(entry.flushTimer);
    this.#hot.delete(entry);
    this.#runs.delete(entry.run.runId);
    for (const notify of entry.waiters) notify(null);
  }

  hasBridgeThread(threadId, external) {
    if (!threadId) return false;
    for (const { run } of this.#runs.values()) {
      if (run.source !== 'bridge' || run.ephemeral) continue;
      const resumed = run.resumedFromThreadId === threadId;
      if (run.threadId !== threadId && !(resumed && (run.threadId || run.status === 'running'))) continue;
      // A CLI turn that finished before its first bridge resume is part of the
      // conversation. Later observations in that rollout mirror the bridge.
      if (external && resumed && TERMINAL_STATUSES.has(external.status) &&
          Number.isFinite(external.finishedAt) && external.finishedAt <= run.startedAt) continue;
      return true;
    }
    return false;
  }

  #latestThreadEntry(threadId, { bridgeOnly = false, persistentOnly = false } = {}) {
    if (!threadId) return;
    return this.#newestFirst().find(({ run }) => (!bridgeOnly || run.source === 'bridge') && (!persistentOnly || !run.ephemeral) &&
      (run.threadId === threadId || (!run.threadId && run.status === 'running' && run.resumedFromThreadId === threadId)));
  }

  findLatestRunByThread(threadId, { persistentOnly = false } = {}) {
    const entry = this.#latestThreadEntry(threadId, { persistentOnly });
    return entry ? this.getRun(entry.run.runId) : null;
  }

  findActiveRunForThread(threadId) {
    if (!threadId) return null;
    const entry = this.#newestFirst().find(({ run }) => run.status === 'running' &&
      (run.threadId === threadId || run.resumedFromThreadId === threadId));
    return entry ? this.#detail(entry) : null;
  }

  findRecentUserTurns({ threadId, cwd, conversationId }) {
    const workspace = normalizeWorkspacePath(cwd).key;
    const id = conversationId?.trim();
    const recent = [];
    for (const { run } of this.#newestFirst()) {
      if (run.source !== 'bridge') continue;
      const sameThread = threadId && (run.threadId === threadId || run.resumedFromThreadId === threadId);
      if (!sameThread && !(id && workspace && run.conversationId === id && normalizeWorkspacePath(run.cwd).key === workspace)) continue;
      const trigger = run.trigger ?? (run.mode === 'compact' ? 'manual' : 'gemini');
      if (trigger === 'gemini') break;
      if (trigger === 'user') {
        const { runId, title, startedAt, status } = run;
        const prompt = this.getRun(runId)?.prompt || title || '';
        recent.push({ runId, threadId: run.threadId || run.resumedFromThreadId, title: truncateText(title || '', 120),
          prompt: truncateText(prompt, 500), startedAt, status });
      }
    }
    return recent;
  }

  onRunFinished(listener) {
    this.#finishedListeners.add(listener);
    return () => this.#finishedListeners.delete(listener);
  }

  enqueueMessage(queueKey, item) {
    const queue = this.#queues.get(queueKey) || [];
    if (queue.length >= 10) throw Object.assign(new Error('QUEUE_FULL'), { code: 'QUEUE_FULL' });
    const queued = { ...item, id: randomUUID(), queueKey, createdAt: Date.now() };
    queue.push(queued);
    this.#queues.set(queueKey, queue);
    this.notifyChange();
    return { ...queued };
  }

  listQueued(queueKey) {
    return (this.#queues.get(queueKey) || []).map(item => ({ ...item }));
  }

  // A new run may receive its thread ID after a message is already queued.
  // Exec can also return a different ID when it resumes an older thread.
  moveQueue(from, run) {
    const to = queueKey(run);
    const queue = this.#queues.get(from);
    if (!queue || from === to) return;
    const threadId = run.threadId || run.resumedFromThreadId;
    for (const item of queue) Object.assign(item, { threadId, queueKey: to, runId: run.runId });
    this.#queues.delete(from);
    this.#queues.set(to, [...(this.#queues.get(to) || []), ...queue]);
    this.notifyChange();
  }

  cancelQueued(queueId) {
    for (const [key, queue] of this.#queues) {
      const index = queue.findIndex(item => item.id === queueId);
      if (index === -1) continue;
      queue.splice(index, 1);
      if (!queue.length) this.#queues.delete(key);
      this.notifyChange();
      return true;
    }
    return false;
  }

  shiftQueued(queueKey) {
    const queue = this.#queues.get(queueKey);
    if (!queue) return null;
    const item = queue.shift();
    if (!queue.length) this.#queues.delete(queueKey);
    this.notifyChange();
    return item;
  }

  findReusableThread({ cwd, conversationId, excludeRunId, excludeThreadId }, readContext) {
    const id = conversationId?.trim();
    const workspace = normalizeWorkspacePath(cwd ?? '').key;
    if (!id || !workspace) return null;
    const checked = new Set();
    const unhealthy = context => context && (context.status !== 'normal' || context.handoffRecommended);
    for (const { run } of this.#newestFirst()) {
      const { threadId } = run;
      if (run.ephemeral || typeof threadId !== 'string' || !threadId.trim() || threadId === excludeThreadId ||
          checked.has(threadId) || run.runId === excludeRunId || run.conversationId?.trim() !== id ||
          normalizeWorkspacePath(run.cwd ?? '').key !== workspace) continue;
      checked.add(threadId);
      if (this.hasActiveRunForThread(threadId)) continue;
      // A legacy continuation can omit the conversation ID. Use its current health,
      // but never follow an old binding into a different workspace or conversation.
      const latest = this.#detail(this.#latestThreadEntry(threadId, { persistentOnly: true }));
      if (latest.status !== 'completed' || latest.runId === excludeRunId || normalizeWorkspacePath(latest.cwd ?? '').key !== workspace ||
          (latest.conversationId && latest.conversationId.trim() !== id)) continue;
      const context = readContext ? readContext(threadId, latest) : latest.context;
      // Reconciliation prefers exact readings over estimates. Only a newer
      // reading can clear a previous warning for a reuse suggestion.
      if (unhealthy(context) || (unhealthy(latest.context) && !(context?.updatedAt > latest.context.updatedAt))) continue;
      return { threadId, runId: latest.runId, title: latest.title, usedPercent: context?.usedPercent ?? null,
        status: context?.status ?? 'normal' };
    }
    return null;
  }

  hasActiveRunForThread(threadId, mode) {
    if (!threadId) return false;
    for (const { run } of this.#runs.values()) {
      if (run.status === 'running' && (!mode || run.mode === mode) &&
        (run.threadId === threadId || run.resumedFromThreadId === threadId)) return true;
    }
    return false;
  }

  updateThreadContext(threadId, context) {
    const entry = this.#latestThreadEntry(threadId, { bridgeOnly: true, persistentOnly: true });
    return entry ? this.updateRunContext(entry.run.runId, context) : false;
  }

  updateRunContext(runId, context) {
    const entry = this.#runs.get(runId);
    if (!entry) return false;
    const { run } = entry;
    const previous = run.context;
    if (context?.source === 'rollout') context = reconcileRolloutContext(previous, context, run);
    const keys = ['usedTokens', 'windowTokens', 'compactionCount', 'status', 'source', 'handoffRecommended'];
    const changed = keys.some(key => previous?.[key] !== context?.[key]);
    if (!changed && (!context || ['updatedAt', 'lastCompactedAt', 'beforeCompactTokens', 'afterCompactTokens']
      .every(key => previous?.[key] === context[key]))) return false;
    // A cold entry needs its timeline restored before publishing another complete snapshot.
    const full = this.#read(runId);
    if (!full) return false;
    full.run.context = context ? { ...context } : null;
    if (full.run.status === 'running') {
      if (full.owned) this.#schedulePersist(full);
    } else if (!full.recovered) {
      this.#persist(full);
    }
    if (changed) this.notifyChange(runId);
    return changed;
  }

  #reconcileBridge(run) {
    if (run.ephemeral) return;
    if (run.threadId) this.removeExternal(externalRunId(run.threadId));
    if (run.resumedFromThreadId && run.resumedFromThreadId !== run.threadId &&
        (run.threadId || run.status === 'running')) {
      this.removeExternal(externalRunId(run.resumedFromThreadId));
    }
  }

  upsertExternal(run, events, rollout) {
    if (run.runId !== externalRunId(run.threadId)) throw new TypeError('Invalid external run identifier');
    const prior = this.#runs.get(run.runId)?.run;
    if (this.#runsDir && (run.status !== 'running' || prior?.status !== 'running')) {
      // A sibling persists its resume before the CLI can append to the rollout.
      this.sync();
    }
    if (this.hasBridgeThread(run.threadId, run)) return;
    const entry = this.#runs.get(run.runId) || newEntry(run, []);
    entry.run = { context: null, ...run, source: 'external', externalReadOnly: true, filesChanged: [...run.filesChanged] };
    entry.events = events.slice(-MAX_EVENTS);
    entry.rollout = rollout;
    entry.run.activityPreview = activityPreview(entry.events.at(-1)) || entry.run.activityPreview;
    this.#runs.set(run.runId, entry);
    if (run.status !== 'running') {
      this.#persist(entry);
      this.#settleRun(entry);
      this.#touch(entry);
    } else {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = undefined;
      entry.writeFailed = false;
      this.#hot.delete(entry);
    }
    // Rollout discovery must never evict a bridge snapshot from disk.
    this.#prune('external');
    this.notifyChange();
  }

  removeExternal(runId) {
    const entry = this.#runs.get(runId);
    if (entry?.run.source !== 'external') return;
    if (this.hasBridgeThread(entry.run.threadId)) {
      if (!this.hasBridgeThread(entry.run.threadId, entry.run)) return;
      // Reconciliation validates the actual disk version under the writer lock.
      if (this.#runsDir) this.#fileStamps.delete(path.join(this.#runsDir, runId + '.json'));
      this.#forget(entry);
      this.notifyChange();
      return;
    }
    try {
      this.#remove(entry);
    } catch (error) {
      if (!FILE_LOCK_ERRORS.has(error.code)) throw error;
      this.#forget(entry);
      process.stderr.write(`Could not remove external snapshot ${runId}: ${error.message}\n`);
    }
    this.notifyChange();
  }

  #persist(entry) {
    clearTimeout(entry.flushTimer);
    entry.flushTimer = undefined;
    if (!this.#runsDir) return;
    entry.savedCount = undefined;
    const target = path.join(this.#runsDir, `${entry.run.runId}.json`);
    try {
      if (entry.run.source === 'external') {
        // Multiple monitors can finish tailing the same rollout out of order.
        // Serialize compare-and-publish so a slower reader cannot roll back
        // the backing data of a cold entry in another process.
        withWriteLock(target, () => {
          let previous;
          try { previous = JSON.parse(fs.readFileSync(target, 'utf8')); } catch (error) {
            if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
          }
          if (previous?.run?.runId === entry.run.runId && Array.isArray(previous.events)) {
            const order = previous.rollout && entry.rollout
              ? previous.rollout.mtime - entry.rollout.mtime || previous.rollout.offset - entry.rollout.offset
              : previous.run.eventCount - entry.run.eventCount;
            const sameTail = order === 0 && entry.rollout && previous.rollout && previous.run.status === entry.run.status;
            if (order > 0 || sameTail) {
              const observedTier = entry.run.serviceTier;
              const observedContext = entry.run.context;
              entry.run = previous.run;
              entry.events = previous.events;
              entry.rollout = previous.rollout;
              entry.currentSnapshot = target;
              // Replaying the identical rollout can fill a field missing from a legacy snapshot.
              if (sameTail && ((!entry.run.serviceTier && observedTier) || (!entry.run.context && observedContext))) {
                entry.run.serviceTier ||= observedTier;
                entry.run.context ||= observedContext;
                this.#writeSnapshot(entry, target);
              }
              return;
            }
          }
          this.#writeSnapshot(entry, target);
        }, 'External rollout snapshot is busy.');
      } else {
        this.#writeSnapshot(entry, target);
      }
      entry.writeFailed = false;
      entry.savedCount = entry.run.eventCount;
    } catch (error) {
      process.stderr.write(`Could not publish snapshot for run ${entry.run.runId}: ${error.message}\n`);
      entry.writeFailed = true;
      this.#hot.delete(entry);
      // Preserve the only complete copy during a disk outage. Retry at low
      // frequency and on shutdown; a successful retry rejoins the bounded LRU.
      if (!this.#closed) {
        entry.flushTimer = setTimeout(() => {
          this.#persist(entry);
          this.#touch(entry);
        }, 15_000);
        entry.flushTimer.unref();
      }
    }
  }

  #writeSnapshot(entry, target) {
    const { run, events, rollout } = entry;
    const pending = `${target}.${randomUUID()}.tmp`;
    let created = false;
    let written = false;
    try {
      const fd = fs.openSync(pending, 'wx', 0o600);
      created = true;
      try {
        fs.writeFileSync(fd, JSON.stringify({ ownerPid: process.pid, run, events, rollout }));
      } finally {
        fs.closeSync(fd);
      }
      written = true;
      publishSnapshot(pending, target);
      entry.currentSnapshot = target;
    } catch (error) {
      if (written && FILE_LOCK_ERRORS.has(error.code)) {
        // A longer lock can outlast all retries. The loader recovers the latest complete
        // staged snapshot by eventCount, including a terminal result on process exit.
        entry.staged.add(pending);
        entry.currentSnapshot = pending;
      } else if (created) {
        try {
          fs.unlinkSync(pending);
        } catch (cleanupError) {
          if (cleanupError.code !== 'ENOENT') process.stderr.write(`${cleanupError.message}\n`);
        }
      }
      if (!entry.staged.has(pending)) throw error;
      process.stderr.write(`Could not publish snapshot for run ${run.runId}: ${error.message}\n`);
    }
    for (const file of entry.staged) {
      if (file === pending) continue;
      try {
        fs.unlinkSync(file);
        entry.staged.delete(file);
      } catch (error) {
        if (error.code === 'ENOENT') entry.staged.delete(file);
        else process.stderr.write(`${error.message}\n`);
      }
    }
  }

  #append(entry, event, ts = Date.now()) {
    const { run, events } = entry;
    const normalized = { ...event, seq: ++run.eventCount, ts };
    timeItem(normalized, entry.itemStarts);
    const activity = activityPreview(normalized);
    if (activity) run.activityPreview = activity;
    events.push(normalized);
    if (events.length > MAX_EVENTS) events.shift();
    return normalized;
  }

  #newestFirst() {
    return [...this.#runs.values()].reverse().sort((a, b) => b.run.startedAt - a.run.startedAt);
  }

  #remove(entry) {
    const { run } = entry;
    if (this.#runsDir) {
      const files = new Set([...entry.staged, path.join(this.#runsDir, `${run.runId}.json`)]);
      // Keep the newest snapshot recoverable if deletion of any older copy fails.
      if (entry.currentSnapshot) {
        files.delete(entry.currentSnapshot);
        files.add(entry.currentSnapshot);
      }
      for (const file of files) {
        try {
          fs.unlinkSync(file);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
    }
    this.#forget(entry);
  }

  #prune(source = 'bridge') {
    if (this.#runs.size <= MAX_RUNS) return;
    const entries = this.#newestFirst().filter(entry => entry.run.source === source);
    let excess = entries.length - MAX_RUNS;
    for (const entry of entries.reverse()) {
      if (excess <= 0) break;
      if (entry.run.status === 'running') continue;
      try {
        this.#remove(entry);
        excess--;
      } catch (error) {
        // An indexer holding this file must not prevent other runs starting or finishing.
        if (!FILE_LOCK_ERRORS.has(error.code)) throw error;
        process.stderr.write(`Could not prune run ${entry.run.runId}: ${error.message}\n`);
      }
    }
  }

  #detail({ run, owned }) {
    return {
      ...run,
      trigger: run.trigger ?? (run.mode === 'compact' ? 'manual' : 'gemini'),
      canSteer: !!(owned && run.status === 'running' && run.canSteer),
      steeredMessages: (run.steeredMessages ?? []).map(message => ({ ...message })),
      serviceTier: run.serviceTier ?? '', // Older snapshots did not record the actual speed.
      ...(run.status === 'running' && !owned ? { externalReadOnly: true } : {}),
      durationMs: run.finishedAt === null ? Math.max(0, Date.now() - run.startedAt) : run.durationMs,
      filesChanged: run.filesChanged.map(change => ({ ...change })),
      usage: run.usage && { ...run.usage },
      context: run.context ? { ...run.context,
        handoffRecommended: run.context.handoffRecommended ?? shouldRecommendHandoff(run.context) } : null,
    };
  }

  createRun({ title, mode, model, reasoningEffort, serviceTier = '', sandbox, cwd, prompt, configSource, resumedFromThreadId = null,
    conversationId, conversationTitle, threadId = null, availableModels, ephemeral = false,
    trigger = mode === 'compact' ? 'manual' : 'gemini' }) {
    const run = {
      source: 'bridge', ...(configSource ? { configSource } : {}), ...(ephemeral && { ephemeral: true }),
      runId: randomUUID(), title, mode, model, reasoningEffort, serviceTier, sandbox, cwd,
      trigger, canSteer: false, steeredMessages: [],
      conversationId: conversationId?.trim() || null, conversationTitle: conversationTitle?.trim() || null,
      status: 'running', threadId, resumedFromThreadId, startedAt: Date.now(), finishedAt: null,
      durationMs: 0, exitCode: null, eventCount: 0, commandCount: 0, filesChanged: [],
      usage: null, context: null, prompt, finalOutput: '', stderr: '', error: null,
    };
    const entry = newEntry(run, []);
    entry.owned = true;
    entry.availableModels = availableModels;
    this.#append(entry, { kind: 'run_started', status: 'in_progress', data: {} }, run.startedAt);
    this.#runs.set(run.runId, entry);
    this.#reconcileBridge(run);
    this.#persist(entry);
    this.#prune();
    this.notifyChange();
    return this.#detail(entry);
  }

  setRunSteerable(runId, value) {
    const entry = this.#runs.get(runId);
    if (!entry?.owned || entry.run.status !== 'running' || entry.run.canSteer === value) return;
    entry.run.canSteer = !!value;
    this.notifyChange(runId);
  }

  updateRunUsage(runId, usage) {
    const entry = this.#runs.get(runId);
    if (!entry?.owned || entry.run.status !== 'running') return;
    entry.run.usage = { ...usage };
    this.#schedulePersist(entry);
    this.notifyChange(runId);
  }

  recordSteer(runId, text) {
    const event = this.addEvent(runId, { kind: 'user_steer', status: 'completed',
      data: { text: truncateText(text), delivery: 'steered' } });
    if (!event) return;
    const entry = this.#runs.get(runId);
    const messages = entry.run.steeredMessages;
    messages.push({ text: truncateText(text, 2000), ts: event.ts });
    if (messages.length > 20) messages.shift();
    this.#persist(entry);
  }

  addEvent(runId, event) {
    const entry = this.#runs.get(runId);
    if (!entry?.owned || entry.run.status !== 'running') return null;
    const { run, commandIds } = entry;
    switch (event.kind) {
      case 'thread_started': {
        const key = queueKey(run);
        run.threadId = typeof event.data.threadId === 'string' ? event.data.threadId : null;
        if (run.threadId) this.moveQueue(key, run);
        this.#reconcileBridge(run);
        break;
      }
      case 'turn_completed': {
        run.usage = event.data.usage;
        if (run.usage && !['app_server', 'rollout'].includes(run.context?.source)) {
          const window = resolveModelContextWindow(run.model, entry.availableModels ?? this.availableModels);
          if (window) run.context = computeContextTelemetry({ source: 'estimate', windowTokens: window.effectiveContextWindow,
            usedTokens: (run.usage.input_tokens || 0) + (run.usage.output_tokens || 0) });
        }
        break;
      }
      case 'agent_message':
        if (event.data.phase !== 'commentary') run.finalOutput = event.data.text;
        break;
      case 'command':
        if (!event.itemId || !commandIds.has(event.itemId)) run.commandCount++;
        if (event.itemId) commandIds.add(event.itemId);
        break;
      case 'file_change': {
        const files = new Map(run.filesChanged.map(change => [change.path, change]));
        for (const change of extractChangedFiles([event])) files.set(change.path, change);
        run.filesChanged = [...files.values()];
        break;
      }
      default:
        break;
    }
    const appended = this.#append(entry, event);
    this.notifyChange(runId);
    this.#schedulePersist(entry);
    return appended;
  }

  #schedulePersist(entry) {
    if (this.#runsDir && !entry.flushTimer) {
      entry.flushTimer = setTimeout(() => this.#persist(entry), 100);
      entry.flushTimer.unref();
    }
  }

  finishRun(runId, { status, exitCode = null, finalOutput, stderr, error = null }) {
    const entry = this.#runs.get(runId);
    if (!entry?.owned || entry.run.status !== 'running') return null;
    if (!TERMINAL_STATUSES.has(status)) throw new RangeError(`Invalid terminal status: ${status}`);
    const { run } = entry;
    const finishedAt = Date.now();
    const durationMs = Math.max(0, finishedAt - run.startedAt);
    Object.assign(run, { status, exitCode, error, finishedAt, durationMs, canSteer: false });
    if (finalOutput !== undefined) run.finalOutput = finalOutput;
    if (stderr !== undefined) run.stderr = stderr;
    this.#append(entry, {
      kind: 'run_finished', status, data: { status, exitCode, error, durationMs },
    }, finishedAt);
    this.#persist(entry);
    const detail = this.#detail(entry);
    for (const notify of entry.waiters) notify(detail);
    entry.commandIds.clear();
    entry.itemStarts.clear();
    this.#touch(entry);
    this.#prune();
    this.notifyChange();
    for (const listener of this.#finishedListeners) listener(detail);
    return detail;
  }

  #cool(entry) {
    // V8 sliced strings (such as titles derived from prompts) can retain a
    // multi-megabyte parent. Detach the summary and bounded dialogue together.
    entry.run = JSON.parse(JSON.stringify({ ...summarize(entry.run), ...dialogueText(entry.run) }));
    entry.events = null;
  }

  #touch(entry) {
    if (!this.#runsDir || entry.run.status === 'running' || entry.run.eventCount !== entry.savedCount) return;
    this.#hot.delete(entry);
    this.#hot.add(entry);
    if (this.#hot.size > HOT_RUN_CACHE_SIZE) {
      const oldest = this.#hot.values().next().value;
      this.#hot.delete(oldest);
      this.#cool(oldest);
    }
  }

  #read(runId, retryMissing = true) {
    const entry = this.#runs.get(runId);
    if (!entry) return null;
    if (entry.events === null) {
      let saved;
      try {
        saved = JSON.parse(retryFileLock(() => fs.readFileSync(entry.currentSnapshot, 'utf8')));
      } catch (error) {
        if (error.code !== 'ENOENT' || !retryMissing) throw error;
        // A peer can publish a staged snapshot or clear this run between polls.
        this.#forget(entry);
        this.#fileStamps.delete(path.join(this.#runsDir, runId + '.json'));
        for (const staged of entry.staged) this.#fileStamps.delete(staged);
        this.sync();
        return this.#read(runId, false);
      }
      if (saved.run?.runId !== runId || !Array.isArray(saved.events)) throw new Error('Invalid run snapshot');
      const recovered = entry.recovered && saved.run.status === 'running' && saved.run.eventCount === entry.savedCount;
      const lifecycle = recovered ? {
        status: entry.run.status, finishedAt: entry.run.finishedAt, durationMs: entry.run.durationMs,
        error: 'Bridge server restarted while run was in progress',
      } : {};
      entry.recovered = recovered;
      entry.run = { conversationId: null, conversationTitle: null, resumedFromThreadId: null, context: null,
        ...saved.run, source: entry.run.source, ...lifecycle };
      entry.savedCount = entry.run.eventCount;
      entry.events = saved.events.slice(-MAX_EVENTS);
      for (const event of entry.events) timeItem(event, entry.itemStarts);
      entry.itemStarts.clear();
    }
    this.#touch(entry);
    return entry;
  }

  getRun(runId) {
    const entry = this.#read(runId);
    return entry ? this.#detail(entry) : null;
  }

  getThreadDialogues(runIds) {
    // No #read here. Projecting history must never promote its command logs
    // into the hot LRU or evict the selected run's event cursor.
    const entries = runIds.map(id => this.#runs.get(id)).filter(Boolean);
    if (!entries.length) return [];
    // Reserve about 1 KiB per run even if hundreds of simultaneous active turns
    // temporarily bypass both 50-run retention limits.
    if (entries.length > 220) entries.splice(0, entries.length - 220);
    const budget = Math.floor((THREAD_DIALOGUE_BYTES - 1) / entries.length) - 1;
    return entries.map(entry => dialogue(this.#detail(entry), budget));
  }

  listRuns() {
    return this.#newestFirst().map(entry => {
      const summary = summarize(this.#detail(entry));
      summary.activityPreview ||= activityPreview(entry.events?.at(-1)) || summary.eventCount + ' 个事件';
      return summary;
    });
  }

  getEvents(runId, afterSeq = 0, limit = 200) {
    const cursor = Number.isSafeInteger(afterSeq) ? Math.max(0, afterSeq) : 0;
    const pageSize = Number.isSafeInteger(limit) ? Math.min(MAX_EVENTS, Math.max(0, limit)) : 200;
    const events = this.#read(runId)?.events || [];
    const index = Math.min(events.length, Math.max(0, cursor + 1 - (events[0]?.seq ?? 1)));
    const page = events.slice(index, index + pageSize);
    return {
      events: page,
      firstRetainedSeq: events[0]?.seq ?? 0,
      nextSeq: page.at(-1)?.seq ?? cursor,
      hasMore: index + page.length < events.length,
    };
  }

  notifyChange(runId) {
    if (!this.#changeWaiters.size) return;
    if (runId) {
      const waiters = this.#changeWaiters.get(runId);
      if (!waiters) return;
      for (const settle of waiters) settle();
      return;
    }
    for (const waiters of this.#changeWaiters.values()) {
      for (const settle of waiters) settle();
    }
  }

  waitForChange(runId, afterSeq = 0, waitMs = 0) {
    const run = this.#runs.get(runId)?.run;
    const delay = Number.isFinite(waitMs) ? Math.min(2500, Math.trunc(waitMs)) : 0;
    if (delay <= 0 || (runId && (!run || run.eventCount > afterSeq))) return Promise.resolve();
    return new Promise(resolve => {
      const waiters = this.#changeWaiters.get(runId) || new Set();
      this.#changeWaiters.set(runId, waiters);
      const settle = () => {
        clearTimeout(timer);
        waiters.delete(settle);
        if (!waiters.size) this.#changeWaiters.delete(runId);
        resolve();
      };
      const timer = setTimeout(settle, delay);
      timer.unref();
      waiters.add(settle);
    });
  }

  waitForRun(runId, timeoutMs = 600_000) {
    const entry = this.#runs.get(runId);
    if (entry?.run.status !== 'running') {
      return Promise.resolve({ timedOutWaiting: false, run: this.getRun(runId) });
    }
    return new Promise(resolve => {
      const notify = run => {
        clearTimeout(timer);
        entry.waiters.delete(notify);
        resolve({ timedOutWaiting: false, run });
      };
      const timer = setTimeout(() => {
        entry.waiters.delete(notify);
        resolve({ timedOutWaiting: true, run: this.#detail(entry) });
      }, timeoutMs);
      entry.waiters.add(notify);
    });
  }

  clearFinishedRuns() {
    let clearedCount = 0;
    try {
      for (const entry of this.#runs.values()) {
        if (entry.run.status === 'running') continue;
        this.#remove(entry);
        clearedCount++;
      }
    } finally {
      if (clearedCount) this.notifyChange();
    }
    return clearedCount;
  }
}

module.exports = { RunStore, HOT_RUN_CACHE_SIZE, externalRunId, queueKey };
