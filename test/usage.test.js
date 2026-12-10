'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { computeContextTelemetry, formatContextSummary, formatContextAdvisory } = require('../src/usage');

test('context telemetry validates counts and applies thresholds to the rounded percentage', () => {
  for (const [usedTokens, windowTokens] of [[-1, 100], [0, 0], ['1', 10], [1, 1.1], [1, 2 ** 53]]) {
    assert.equal(computeContextTelemetry({ usedTokens, windowTokens }), null);
  }
  for (const [usedTokens, usedPercent, status] of [[0, 0, 'normal'], [699, 69.9, 'normal'],
    [700, 70, 'warn'], [849, 84.9, 'warn'], [850, 85, 'critical'], [1300, 100, 'critical']]) {
    const context = computeContextTelemetry({ usedTokens, windowTokens: 1000, updatedAt: 123 });
    assert.deepEqual(context, { usedTokens, windowTokens: 1000, usedPercent,
      remainingTokens: Math.max(0, 1000 - usedTokens), status, source: 'rollout', compactionCount: 0,
      lastCompactedAt: null, updatedAt: 123 });
  }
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
