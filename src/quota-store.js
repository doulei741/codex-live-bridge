'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { publishSnapshot, retryFileLock } = require('./atomic-json');
const { fileStamp, withWriteLock } = require('./settings-store');

const text = value => typeof value === 'string' && value.trim() ? value.trim().slice(0, 256) : null;
const positive = value => Number.isSafeInteger(value) && value > 0 ? value : null;

function normalizeWindow(raw) {
  const used = raw?.usedPercent ?? raw?.used_percent;
  if (!Number.isFinite(used)) return null;
  const usedPercent = Math.min(100, Math.max(0, used));
  return {
    usedPercent, remainingPercent: 100 - usedPercent,
    windowMinutes: positive(raw.windowDurationMins ?? raw.window_minutes ?? raw.windowMinutes),
    resetsAt: positive(raw.resetsAt ?? raw.resets_at), // Unix seconds, unlike updatedAt (ms).
  };
}

function normalizeRateLimits(raw, { source = 'rollout', updatedAt = Date.now() } = {}) {
  const limits = raw?.rateLimits ?? raw;
  if (!limits || typeof limits !== 'object') return null;
  const primary = normalizeWindow(limits.primary);
  const secondary = normalizeWindow(limits.secondary);
  const planType = text(limits.planType ?? limits.plan_type);
  const reachedType = text(limits.rateLimitReachedType ?? limits.rate_limit_reached_type ?? limits.reachedType);
  const c = limits.credits;
  const credits = c && typeof c === 'object' && !Array.isArray(c) &&
    ('hasCredits' in c || 'has_credits' in c || 'unlimited' in c || 'balance' in c) ? {
      hasCredits: (c.hasCredits ?? c.has_credits) === true, unlimited: c.unlimited === true,
      balance: Number.isFinite(c.balance) ? String(c.balance) : text(c.balance),
    } : null;
  if (!primary && !secondary && !credits && !planType && !reachedType) return null;
  return {
    planType, limitId: text(limits.limitId ?? limits.limit_id), limitName: text(limits.limitName ?? limits.limit_name),
    primary, secondary, credits, reachedType, source: text(source) || 'rollout',
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now(),
  };
}

function merge(previous, next) {
  if (!previous) return next;
  // The watcher can replay yesterday's backlog after today's app-server notification.
  if (next.updatedAt < previous.updatedAt) return previous;
  const merged = { ...next };
  if (!next.planType || !previous.planType || next.planType === previous.planType) {
    merged.planType ??= previous.planType;
    merged.credits ??= previous.credits;
    if (!next.limitId || !previous.limitId || next.limitId === previous.limitId) {
      for (const field of ['limitId', 'limitName', 'primary', 'secondary']) merged[field] ??= previous[field];
    }
  }
  // Both feeds often report the very same sample.
  if (next.updatedAt - previous.updatedAt <= 5000 &&
      isDeepStrictEqual(previous, { ...merged, updatedAt: previous.updatedAt, source: previous.source })) return previous;
  return merged;
}

class QuotaStore {
  constructor({ dataDir } = {}) {
    this.file = dataDir && path.join(dataDir, 'quota.json');
    this.snapshot = null;
  }

  read() {
    if (!this.file) return this.snapshot;
    try {
      const stamp = retryFileLock(() => fileStamp(this.file));
      if (stamp === this.stamp) return this.snapshot;
      if (!stamp) this.snapshot = null;
      else {
        const contents = retryFileLock(() => fs.readFileSync(this.file, 'utf8'));
        try {
          const raw = JSON.parse(contents);
          this.snapshot = normalizeRateLimits(raw, raw || {});
        } catch { this.snapshot = null; }
      }
      this.stamp = stamp;
    } catch { /* Keep the last known sample if another process has the file locked. */ }
    return this.snapshot;
  }

  update(raw, meta) {
    const next = normalizeRateLimits(raw, meta);
    const previous = this.read();
    if (!next) return previous;
    const candidate = merge(previous, next);
    if (candidate === previous) return previous;
    if (!this.file) {
      this.snapshot = candidate;
      return candidate;
    }
    if (!previous) fs.mkdirSync(path.dirname(this.file), { recursive: true });
    return withWriteLock(this.file, () => {
      // A different Gemini window may have published while we waited.
      const current = this.read();
      const snapshot = current === previous ? candidate : merge(current, next);
      if (snapshot === current) return current;
      const pending = this.file + '.' + randomUUID() + '.tmp';
      fs.writeFileSync(pending, JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 });
      try { publishSnapshot(pending, this.file); }
      catch (error) { fs.unlinkSync(pending); throw error; }
      this.stamp = fileStamp(this.file);
      this.snapshot = snapshot;
      return snapshot;
    }, 'Codex quota is busy. Please retry.');
  }
}

module.exports = { QuotaStore, normalizeRateLimits };
