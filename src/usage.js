'use strict';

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

module.exports = { formatUsage };
