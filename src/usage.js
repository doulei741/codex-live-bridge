'use strict';

const CONTEXT_WARN_PERCENT = 70;
const CONTEXT_CRITICAL_PERCENT = 85;
const CONTEXT_HANDOFF_COMPACTIONS = 2;
const CONTEXT_POST_COMPACT_HANDOFF_PERCENT = 65;

function cacheHitRate(usage) {
  if (!Number.isSafeInteger(usage?.input_tokens) || usage.input_tokens <= 0 ||
    !Number.isSafeInteger(usage.cached_input_tokens) || usage.cached_input_tokens < 0) return null;
  return Math.min(100, Math.round(usage.cached_input_tokens * 100 / usage.input_tokens));
}

function shouldRecommendHandoff({ usedPercent, usedTokens, compactionCount = 0, afterCompactTokens = null }) {
  return (compactionCount >= CONTEXT_HANDOFF_COMPACTIONS && usedPercent >= CONTEXT_WARN_PERCENT) ||
    (afterCompactTokens != null && usedTokens === afterCompactTokens && usedPercent >= CONTEXT_POST_COMPACT_HANDOFF_PERCENT);
}

function computeContextTelemetry({ usedTokens, windowTokens, source = 'rollout', compactionCount = 0,
  lastCompactedAt = null, beforeCompactTokens = null, afterCompactTokens = null, updatedAt = Date.now() }) {
  if (!Number.isSafeInteger(usedTokens) || usedTokens < 0 || !Number.isSafeInteger(windowTokens) || windowTokens <= 0) return null;
  const usedPercent = Math.min(100, Math.round((usedTokens / windowTokens) * 1000) / 10);
  const status = usedPercent >= CONTEXT_CRITICAL_PERCENT ? 'critical' : usedPercent >= CONTEXT_WARN_PERCENT ? 'warn' : 'normal';
  const handoffRecommended = shouldRecommendHandoff({ usedPercent, usedTokens, compactionCount, afterCompactTokens });
  return { usedTokens, windowTokens, usedPercent, remainingTokens: Math.max(0, windowTokens - usedTokens),
    status, handoffRecommended, source, compactionCount, lastCompactedAt,
    ...(beforeCompactTokens != null && { beforeCompactTokens }),
    ...(afterCompactTokens != null && { afterCompactTokens }), updatedAt };
}

function compact(value) {
  return value < 1000 ? String(value) : `${(value / 1000).toFixed(1)}k`;
}

function reconcileRolloutContext(previous, rollout, run = {}) {
  const context = mergeRolloutContext(previous, rollout, run);
  if (!context) return null;
  // The newest sample and the retained compaction history may come from different sources.
  const handoffRecommended = shouldRecommendHandoff(context);
  return context.handoffRecommended === handoffRecommended ? context : { ...context, handoffRecommended };
}

function mergeRolloutContext(previous, rollout, run) {
  if (!rollout) return previous ?? null;
  // A flushed token record can lag the app-server notification. Its timestamp
  // refers to the sample, even if a later compaction marker is already on disk.
  if (previous && previous.source !== 'estimate' && (rollout.updatedAt < previous.updatedAt ||
    (rollout.updatedAt === previous.updatedAt && previous.source === 'app_server'))) return previous;
  if (!previous && run.mode === 'compact' && run.status === 'completed' && rollout.updatedAt < run.finishedAt) return null;
  if (!previous || (previous.compactionCount ?? 0) < rollout.compactionCount) return rollout;
  return { ...rollout, compactionCount: previous.compactionCount,
    lastCompactedAt: previous.lastCompactedAt ?? rollout.lastCompactedAt,
    ...(previous.beforeCompactTokens != null && { beforeCompactTokens: previous.beforeCompactTokens }),
    ...(previous.afterCompactTokens != null && { afterCompactTokens: previous.afterCompactTokens }) };
}

function formatContextSummary(context) {
  if (!context) return '';
  const { usedTokens, windowTokens, usedPercent, remainingTokens, compactionCount, source } = context;
  return `Context: ${compact(usedTokens)} / ${compact(windowTokens)} (${usedPercent}%, ${compact(remainingTokens)} left)`
    + (compactionCount > 0 ? ` · compacted ${compactionCount}x` : '') + (source === 'estimate' ? ' (est.)' : '')
    + (context.handoffRecommended ? ' · handoff recommended' : '');
}

function formatContextAdvisory(context, threadId) {
  if (!context) return '';
  const { usedTokens, windowTokens, remainingTokens, usedPercent } = context;
  const fraction = `Context is at ${usedPercent}% (${compact(usedTokens)} / ${compact(windowTokens)}, `;
  if (context.handoffRecommended) {
    return `WARNING [CONTEXT_HANDOFF_RECOMMENDED]: ${fraction}compacted ${context.compactionCount}x). `
      + `Instead of compacting thread ${threadId || 'this session'} again, write a concise handoff summary `
      + '(completed edits, key files, constraints, remaining work, verification status) and start a fresh Codex thread (omit resume_thread_id) with that summary.';
  }
  if (context.status === 'normal') return '';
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
  const { input_tokens: input, output_tokens: output, reasoning_output_tokens: reasoning } = usage;
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const compact = value => value < 1_000 ? String(value) : `${Number((value / 1_000).toFixed(1))}k`;
  const parts = [];
  if (count(input)) {
    const rate = cacheHitRate(usage);
    parts.push(`${compact(input)} in` + (rate == null ? '' : ` (${rate}% cached)`));
  }
  if (count(output)) parts.push(`${compact(output)} out`);
  if (count(reasoning)) parts.push(`${compact(reasoning)} reasoning`);
  return parts.join(' · ');
}

module.exports = { formatUsage, cacheHitRate, compact, shouldRecommendHandoff, computeContextTelemetry,
  formatContextSummary, formatContextAdvisory, reconcileRolloutContext,
  CONTEXT_WARN_PERCENT, CONTEXT_CRITICAL_PERCENT, CONTEXT_HANDOFF_COMPACTIONS, CONTEXT_POST_COMPACT_HANDOFF_PERCENT };
