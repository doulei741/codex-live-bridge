'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { QuotaStore, normalizeRateLimits } = require('../src/quota-store');

const rollout = {
  plan_type: 'pro', limit_id: 'codex', limit_name: 'Codex',
  primary: { used_percent: 9.5, window_minutes: 300, resets_at: 1900000000 },
  secondary: { used_percent: 125, window_minutes: 10080 },
  credits: { has_credits: true, unlimited: false, balance: '12.30' },
  rate_limit_reached_type: 'rate_limit_reached',
};
const live = {
  planType: 'pro', limitId: 'codex', limitName: 'Codex',
  primary: { usedPercent: 9.5, windowDurationMins: 300, resetsAt: 1900000000 },
  secondary: { usedPercent: 100, windowDurationMins: 10080 },
  credits: { hasCredits: true, unlimited: false, balance: '12.30' },
  rateLimitReachedType: 'rate_limit_reached',
};

test('quota whitelists and normalizes app-server responses and rollout windows', () => {
  const expected = {
    planType: 'pro', limitId: 'codex', limitName: 'Codex',
    primary: { usedPercent: 9.5, remainingPercent: 90.5, windowMinutes: 300, resetsAt: 1900000000 },
    secondary: { usedPercent: 100, remainingPercent: 0, windowMinutes: 10080, resetsAt: null },
    credits: live.credits, reachedType: live.rateLimitReachedType, source: 'rollout', updatedAt: 42,
  };
  assert.deepEqual(normalizeRateLimits(rollout, { updatedAt: 42 }), expected);
  assert.deepEqual(normalizeRateLimits({ rateLimits: live, accountId: 'private' }, { source: 'app_server', updatedAt: 42 }),
    { ...expected, source: 'app_server' });
  assert.deepEqual(normalizeRateLimits(expected, expected), expected);
});

test('quota rejects empty samples and bounds malformed values', () => {
  for (const value of [null, {}, { rateLimits: {} }, { credits: {} }, { secondary: { used_percent: Infinity } }]) {
    assert.equal(normalizeRateLimits(value), null);
  }
  const snapshot = normalizeRateLimits({ credits: { has_credits: false, unlimited: true },
    primary: { used_percent: -1, window_minutes: 0, resets_at: -42 } });
  assert.deepEqual(snapshot.primary, { usedPercent: 0, remainingPercent: 100, windowMinutes: null, resetsAt: null });
  assert.deepEqual(snapshot.credits, { hasCredits: false, unlimited: true, balance: null });
});

test('quota merges sparse rolling samples and ignores duplicate and stale updates', () => {
  const store = new QuotaStore();
  assert.equal(store.read(), null);
  const first = store.update(rollout, { updatedAt: 1000 });
  assert.equal(store.update(live, { source: 'app_server', updatedAt: 6000 }), first);
  const fresh = store.update(live, { source: 'app_server', updatedAt: 6001 });
  assert.equal(fresh.updatedAt, 6001);
  const sparse = store.update({ primary: { ...live.primary, usedPercent: 30 }, planType: null, credits: null },
    { source: 'app_server', updatedAt: 7000 });
  assert.equal(sparse.planType, 'pro');
  assert.deepEqual(sparse.credits, live.credits);
  assert.equal(sparse.primary.remainingPercent, 70);
  assert.deepEqual(sparse.secondary, first.secondary);
  assert.equal(sparse.reachedType, null);
  assert.equal(store.update(rollout, { updatedAt: 6999 }), sparse);
  assert.equal(store.update(null), sparse);
  assert.equal(store.read(), sparse);
});

test('quota publishes atomically across windows and rereads only changed stamps', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-quota-test-'));
  const writer = new QuotaStore({ dataDir });
  const reader = new QuotaStore({ dataDir });
  assert.equal(reader.read(), null);
  const first = writer.update(rollout, { updatedAt: 1 });
  const reads = t.mock.method(fs, 'readFileSync');
  const writes = t.mock.method(fs, 'writeFileSync');
  assert.deepEqual(reader.read(), first);
  assert.deepEqual(reader.read(), first);
  assert.equal(writer.update(live, { updatedAt: 2 }), first);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(writes.mock.callCount(), 0);
  const next = writer.update({ primary: { used_percent: 80 } }, { updatedAt: 3 });
  assert.deepEqual(reader.read(), next);
  assert.equal(reads.mock.callCount(), 2);
  assert.deepEqual(fs.readdirSync(dataDir), ['quota.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'quota.json'), 'utf8')), next);
});
