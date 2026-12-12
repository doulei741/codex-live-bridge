'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { cacheHitRate, shouldRecommendHandoff, computeContextTelemetry, formatContextSummary,
  formatContextAdvisory, reconcileRolloutContext } = require('../src/usage');

test('cache hit rate rounds, caps at 100%, and distinguishes missing counts from zero hits', () => {
  assert.equal(cacheHitRate(null), null);
  for (const [input_tokens, cached_input_tokens, expected] of [
    [3, 2, 67], [4, 0, 0], [4, 5, 100], [0, 0, null], [-1, 0, null], [4, -1, null],
    [4, undefined, null], ['4', 1, null], [4, 1.5, null], [2 ** 53, 1, null], [4, 2 ** 53, null],
  ]) assert.equal(cacheHitRate({ input_tokens, cached_input_tokens }), expected);
});

test('handoff depends on repeated compaction or the immediate post-compaction reading', () => {
  for (const [compactionCount, usedPercent, expected] of [[1, 80, false], [2, 69.9, false], [2, 70, true]]) {
    assert.equal(shouldRecommendHandoff({ compactionCount, usedPercent }), expected);
  }
  for (const [usedTokens, usedPercent, afterCompactTokens, expected] of [
    [649, 64.9, 649, false], [650, 65, 650, true], [651, 65.1, 650, false],
  ]) {
    assert.equal(shouldRecommendHandoff({ usedTokens, usedPercent, afterCompactTokens }), expected);
  }
});

test('context telemetry validates counts and applies thresholds to the rounded percentage', () => {
  for (const [usedTokens, windowTokens] of [[-1, 100], [0, 0], ['1', 10], [1, 1.1], [1, 2 ** 53]]) {
    assert.equal(computeContextTelemetry({ usedTokens, windowTokens }), null);
  }
  for (const [usedTokens, usedPercent, status] of [[0, 0, 'normal'], [699, 69.9, 'normal'],
    [700, 70, 'warn'], [849, 84.9, 'warn'], [850, 85, 'critical'], [1300, 100, 'critical']]) {
    const context = computeContextTelemetry({ usedTokens, windowTokens: 1000, updatedAt: 123 });
    assert.deepEqual(context, { usedTokens, windowTokens: 1000, usedPercent,
      remainingTokens: Math.max(0, 1000 - usedTokens), status, handoffRecommended: false, source: 'rollout', compactionCount: 0,
      lastCompactedAt: null, updatedAt: 123 });
  }
});

test('handoff takes priority over both normal and critical pressure in summaries and advisories', () => {
  const after = computeContextTelemetry({ usedTokens: 650, windowTokens: 1000, afterCompactTokens: 650, compactionCount: 1 });
  assert.equal(after.handoffRecommended, true);
  assert.equal(formatContextSummary(after), 'Context: 650 / 1.0k (65%, 350 left) · compacted 1x · handoff recommended');
  assert.equal(formatContextAdvisory(after, 'id'), 'WARNING [CONTEXT_HANDOFF_RECOMMENDED]: Context is at 65% (650 / 1.0k, compacted 1x). Instead of compacting thread id again, write a concise handoff summary (completed edits, key files, constraints, remaining work, verification status) and start a fresh Codex thread (omit resume_thread_id) with that summary.');
  const critical = computeContextTelemetry({ usedTokens: 850, windowTokens: 1000, compactionCount: 2 });
  assert.match(formatContextAdvisory(critical), /^WARNING \[CONTEXT_HANDOFF_RECOMMENDED\].*compacted 2x.*thread this session again/);
});

test('reconciliation derives handoff from the newest reading and retained compaction history', () => {
  const reading = (usedTokens, updatedAt) => computeContextTelemetry({ usedTokens, windowTokens: 1000, updatedAt });
  const after = { ...reading(650, 2), source: 'app_server', compactionCount: 1, afterCompactTokens: 650 };
  assert.equal(reconcileRolloutContext(after, reading(640, 1)).handoffRecommended, true);
  const current = reconcileRolloutContext(after, reading(650, 3));
  assert.equal(current.handoffRecommended, true);
  assert.equal(reconcileRolloutContext(current, reading(651, 4)).handoffRecommended, false);
  const repeated = reconcileRolloutContext({ ...current, compactionCount: 2 }, reading(700, 5));
  assert.equal(repeated.handoffRecommended, true);
  assert.equal(reconcileRolloutContext(repeated, reading(699, 6)).handoffRecommended, false);
  const legacy = { ...reading(600, 1), compactionCount: undefined, handoffRecommended: undefined };
  assert.equal(reconcileRolloutContext(legacy, { ...reading(700, 2), compactionCount: 2 }).handoffRecommended, true);
});

test('formats estimates, compaction history and actionable advisories with or without a thread', () => {
  const context = computeContextTelemetry({ usedTokens: 110400, windowTokens: 258400, compactionCount: 2,
    beforeCompactTokens: 170000, afterCompactTokens: 0, source: 'estimate' });
  assert.equal(context.beforeCompactTokens, 170000);
  assert.equal(context.afterCompactTokens, 0);
  assert.equal(formatContextSummary(context), 'Context: 110.4k / 258.4k (42.7%, 148.0k left) · compacted 2x (est.)');
  assert.equal(formatContextAdvisory(context, 'id'), '');
  assert.equal(formatContextSummary(null), '');
  assert.equal(formatContextAdvisory(null), '');
  const warn = computeContextTelemetry({ usedTokens: 700, windowTokens: 1000 });
  const critical = computeContextTelemetry({ usedTokens: 850, windowTokens: 1000 });
  assert.equal(formatContextAdvisory(warn, 'id'), 'ADVISORY [CONTEXT_WARNING]: Context is at 70% (700 / 1.0k, 300 left). Before sending another large follow-up on thread id, consider calling codex_compact({"thread_id":"id"}) to compact context.');
  assert.match(formatContextAdvisory(warn), /Consider starting a fresh thread/);
  assert.equal(formatContextAdvisory(critical, 'id'), 'WARNING [CONTEXT_CRITICAL]: Context is at 85% (850 / 1.0k, only 150 left). PRIORITIZE calling codex_compact({"thread_id":"id"}) before resuming this thread to avoid context overflow and model failure.');
  assert.match(formatContextAdvisory(critical), /Start a fresh Codex thread/);
});
