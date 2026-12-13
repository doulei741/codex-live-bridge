'use strict';

const TEXT_LIMIT = 65_536;

function truncateText(text, limit = TEXT_LIMIT, originalLength) {
  if (typeof text !== 'string') text = String(text);
  originalLength ??= text.length;
  if (originalLength <= limit) return text;

  // Include the marker in the limit and avoid cutting a UTF-16 surrogate pair.
  let end = limit;
  let suffix;
  do {
    suffix = `\n... [truncated ${originalLength - end} chars]`;
    const prefixLimit = limit - suffix.length;
    if (end <= prefixLimit) break;
    end = prefixLimit;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xD800 && last <= 0xDBFF) end--;
  } while (true);
  return text.slice(0, end) + suffix;
}

function truncateJson(value, limit) {
  if (value == null) return null;
  return truncateText(typeof value === 'string' ? value : JSON.stringify(value), limit);
}

function normalizeChanges(changes) {
  if (!Array.isArray(changes)) return [];
  return changes
    .filter(change => typeof change?.path === 'string' && change.path)
    .map(({ path, kind }) => ({
      path,
      kind: typeof kind === 'string' && kind ? kind : 'update',
    }));
}

function systemLog(line, level = line.includes('ERROR') ? 'error' : 'info') {
  return { kind: 'system_log', data: { level, text: truncateText(line) } };
}

function messageData(text, phase) {
  const data = { text: truncateText(text || '') };
  if (phase === 'commentary' || phase === 'final_answer') data.phase = phase;
  return data;
}

function parseItem(phase, item) {
  const itemId = typeof item.id === 'string' ? { itemId: item.id } : {};
  const status = item.status === 'failed' ? 'failed'
    : phase === 'item.completed' || item.status === 'completed' ? 'completed'
      : 'in_progress';
  const base = { ...itemId, status };
  switch (item.type) {
    case 'context_compaction':
    case 'ContextCompaction': {
      const data = {};
      for (const key of ['beforeTokens', 'afterTokens', 'windowTokens', 'beforePercent', 'afterPercent', 'savedTokens']) {
        const value = item[key] ?? item[key.replace(/[A-Z]/g, c => '_' + c.toLowerCase())];
        if (Number.isFinite(value) && value >= 0) data[key] = value;
      }
      return { ...base, kind: 'context_compaction', data };
    }
    case 'agent_message':
      return { ...base, kind: 'agent_message', data: messageData(item.text, item.phase) };
    case 'reasoning': {
      const text = item.text || (Array.isArray(item.summary) ? item.summary.join('\n') : '');
      return { ...base, kind: 'reasoning', data: { text: truncateText(text) } };
    }
    case 'command_execution':
      return {
        ...base,
        kind: 'command',
        data: {
          command: item.command || '',
          output: truncateText(item.aggregated_output || ''),
          exitCode: item.exit_code ?? null,
        },
      };
    case 'file_change':
      return { ...base, kind: 'file_change', data: { changes: normalizeChanges(item.changes) } };
    case 'collab_tool_call':
      return { ...base, kind: 'tool_call', data: { server: 'subagent', tool: item.tool || 'activity',
        result: truncateJson(item.agents_states, 16_384) } };
    case 'mcp_tool_call':
      return {
        ...base,
        kind: 'tool_call',
        data: {
          server: item.server || '',
          tool: item.tool || '',
          arguments: item.arguments,
          result: truncateJson(item.result, 16_384),
          error: item.error || null,
        },
      };
    case 'web_search':
      return { ...base, kind: 'web_search', data: { query: item.query || '' } };
    case 'todo_list':
      return { ...base, kind: 'todo_list', data: { items: Array.isArray(item.items) ? item.items : [] } };
    case 'error':
      return { ...systemLog(item.message || JSON.stringify(item), 'error'), ...itemId, status: 'failed' };
    default:
      return {
        ...systemLog(`[${item.type}] ${truncateJson(item, 4_096)}`, 'info'),
        ...base,
      };
  }
}

function normalizeAppServerChanges(changes) {
  const entries = Array.isArray(changes) ? changes : Object.entries(changes || {}).map(([path, value]) =>
    ({ path, kind: value?.kind ?? value }));
  return normalizeChanges(entries.map(change => ({ path: change?.path, kind: change?.kind?.type ?? change?.kind })));
}

// Translate the v2 app-server spelling once so exec and app-server share
// truncation, event statuses, and the shape of every timeline row.
function parseAppServerItem(item, completed) {
  if (!item) return null;
  const parse = (type, data) => parseItem(completed ? 'item.completed' : 'item.started', { ...item, type, ...data });
  switch (item.type) {
    case 'agentMessage':
      return parse('agent_message');
    case 'reasoning': {
      const text = value => Array.isArray(value)
        ? value.map(part => typeof part === 'string' ? part : part?.text).filter(Boolean).join('\n') : value;
      return parse('reasoning', { text: text(item.summary) || text(item.content) || item.text || '' });
    }
    case 'commandExecution': {
      const event = parse('command_execution', {
        command: Array.isArray(item.command) ? item.command.join(' ') : item.command,
        aggregated_output: item.aggregatedOutput, exit_code: item.exitCode,
      });
      if (Number.isFinite(item.startedAt)) event.startedAt = item.startedAt;
      if (Number.isFinite(item.durationMs)) event.durationMs = item.durationMs;
      return event;
    }
    case 'fileChange':
      return parse('file_change', { changes: normalizeAppServerChanges(item.changes) });
    case 'mcpToolCall':
      return parse('mcp_tool_call');
    case 'collabAgentToolCall':
    case 'subAgentActivity':
      return parse('collab_tool_call', { tool: item.tool || item.kind,
        agents_states: item.agentsStates || [item.agentPath, item.model, item.reasoningEffort].filter(Boolean).join(' · ') });
    case 'webSearch':
      return parse('web_search');
    case 'contextCompaction':
      return parse('context_compaction');
    default:
      // userMessage echoes are already represented by run.prompt or recordSteer.
      return null;
  }
}

function parseCodexLine(line) {
  if (!line.trim()) return [];
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return [systemLog(line)];
  }

  switch (obj?.type) {
    case 'thread.started':
      return [{ kind: 'thread_started', data: { threadId: obj.thread_id } }];
    case 'turn.started':
      return [{ kind: 'turn_started', data: {} }];
    case 'turn.completed':
      return [{ kind: 'turn_completed', data: { usage: obj.usage || null } }];
    case 'turn.failed':
    case 'error':
      return [systemLog(obj.message || obj.error?.message || JSON.stringify(obj), 'error')];
    case 'item.started':
    case 'item.updated':
    case 'item.completed':
      if (obj.item && typeof obj.item.type === 'string') return [parseItem(obj.type, obj.item)];
      break;
    default:
      break;
  }
  return [systemLog(line)];
}

function extractChangedFiles(events) {
  const files = new Map();
  for (const event of events) {
    if (event.kind !== 'file_change') continue;
    for (const change of normalizeChanges(event.data.changes)) files.set(change.path, change);
  }
  return [...files.values()];
}

module.exports = { parseCodexLine, parseAppServerItem, extractChangedFiles, systemLog, truncateText, messageData, TEXT_LIMIT };
