'use strict';

const CONTEXT_WARN_PERCENT = 70;
const CONTEXT_CRITICAL_PERCENT = 85;

function computeContextTelemetry({ usedTokens, windowTokens, source = 'rollout', compactionCount = 0,
  lastCompactedAt = null, beforeCompactTokens = null, afterCompactTokens = null, updatedAt = Date.now() }) {
  if (!Number.isSafeInteger(usedTokens) || usedTokens < 0 || !Number.isSafeInteger(windowTokens) || windowTokens <= 0) return null;
  const usedPercent = Math.min(100, Math.round((usedTokens / windowTokens) * 1000) / 10);
  const status = usedPercent >= CONTEXT_CRITICAL_PERCENT ? 'critical' : usedPercent >= CONTEXT_WARN_PERCENT ? 'warn' : 'normal';
  return { usedTokens, windowTokens, usedPercent, remainingTokens: Math.max(0, windowTokens - usedTokens),
    status, source, compactionCount, lastCompactedAt,
    ...(beforeCompactTokens != null && { beforeCompactTokens }),
    ...(afterCompactTokens != null && { afterCompactTokens }), updatedAt };
}

function compact(value) {
  return value < 1000 ? String(value) : `${(value / 1000).toFixed(1)}k`;
}

function reconcileRolloutContext(previous, rollout, run = {}) {
  if (!rollout) return previous ?? null;
  // A flushed token record can lag the app-server notification. Its timestamp
  // refers to the sample, even if a later compaction marker is already on disk.
  if (previous && previous.source !== 'estimate' && (rollout.updatedAt < previous.updatedAt ||
    (rollout.updatedAt === previous.updatedAt && previous.source === 'app_server'))) return previous;
  if (!previous && run.mode === 'compact' && run.status === 'completed' && rollout.updatedAt < run.finishedAt) return null;
  if (!previous || previous.compactionCount < rollout.compactionCount) return rollout;
  return { ...rollout, compactionCount: previous.compactionCount,
    lastCompactedAt: previous.lastCompactedAt ?? rollout.lastCompactedAt,
    ...(previous.beforeCompactTokens != null && { beforeCompactTokens: previous.beforeCompactTokens }),
    ...(previous.afterCompactTokens != null && { afterCompactTokens: previous.afterCompactTokens }) };
}

function formatContextSummary(context) {
  if (!context) return '';
  const { usedTokens, windowTokens, usedPercent, remainingTokens, compactionCount, source } = context;
  return `Context: ${compact(usedTokens)} / ${compact(windowTokens)} (${usedPercent}%, ${compact(remainingTokens)} left)`
    + (compactionCount > 0 ? ` · compacted ${compactionCount}x` : '') + (source === 'estimate' ? ' (est.)' : '');
}

function formatContextAdvisory(context, threadId) {
  if (!context || context.status === 'normal') return '';
  const { usedTokens, windowTokens, remainingTokens, usedPercent } = context;
  const fraction = `Context is at ${usedPercent}% (${compact(usedTokens)} / ${compact(windowTokens)}, `;
  const call = `codex_compact(${JSON.stringify({ thread_id: threadId })})`;
  if (context.status === 'warn') {
    return `ADVISORY [CONTEXT_WARNING]: ${fraction}${compact(remainingTokens)} left). ` + (threadId
      ? `Before sending another large follow-up on thread ${threadId}, consider calling ${call} to compact context.`
      : 'Consider starting a fresh thread if further heavy steps are needed.');
  }
  return `WARNING [CONTEXT_CRITICAL]: ${fraction}only ${compact(remainingTokens)} left). ` + (threadId
    ? `PRIORITIZE calling ${call} before resuming this thread to avoid context overflow and model failure.`
    : 'Start a fresh Codex thread instead of continuing this session to avoid context overflow.');
}

function formatUsage(usage) {
  if (!usage) return '';
  const { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: reasoning } = usage;
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const compact = value => value < 1_000 ? String(value) : `${Number((value / 1_000).toFixed(1))}k`;
  const parts = [];
  if (count(input)) {
    const hitRate = count(cached) && input > 0 ? ` (${Math.min(100, Math.round(cached * 100 / input))}% cached)` : '';
    parts.push(`${compact(input)} in${hitRate}`);
  }
  if (count(output)) parts.push(`${compact(output)} out`);
  if (count(reasoning)) parts.push(`${compact(reasoning)} reasoning`);
  return parts.join(' · ');
}

module.exports = { formatUsage, compact, computeContextTelemetry, formatContextSummary, formatContextAdvisory, reconcileRolloutContext,
  CONTEXT_WARN_PERCENT, CONTEXT_CRITICAL_PERCENT };
