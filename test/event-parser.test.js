'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseCodexLine, extractChangedFiles } = require('../src/event-parser');

// Wire shapes from openai/codex at rust-v0.171.0, codex-rs/exec/src/exec_events.rs.
test('normalizes Codex 0.171.0 thread and turn JSONL, including absent usage and failures', () => {
  const samples = [
    ['{"type":"thread.started","thread_id":"00000000-0000-7000-8000-000000000001"}',
      { kind: 'thread_started', data: { threadId: '00000000-0000-7000-8000-000000000001' } }],
    ['{"type":"turn.started"}', { kind: 'turn_started', data: {} }],
    ['{"type":"turn.completed","usage":{"input_tokens":811,"cached_input_tokens":640,"cache_write_input_tokens":0,"output_tokens":46,"reasoning_output_tokens":18}}',
      { kind: 'turn_completed', data: { usage: {
        input_tokens: 811, cached_input_tokens: 640, cache_write_input_tokens: 0,
        output_tokens: 46, reasoning_output_tokens: 18,
      } } }],
    ['{"type":"turn.completed"}', { kind: 'turn_completed', data: { usage: null } }],
    ['{"type":"turn.failed","error":{"message":"service unavailable"}}',
      { kind: 'system_log', data: { level: 'error', text: 'service unavailable' } }],
    ['{"type":"error","message":"disconnected"}',
      { kind: 'system_log', data: { level: 'error', text: 'disconnected' } }],
    ['{"type":"error"}', { kind: 'system_log', data: { level: 'error', text: '{"type":"error"}' } }],
  ];
  for (const [line, expected] of samples) assert.deepEqual(parseCodexLine(line), [expected], line);
});

test('normalizes Codex 0.171.0 item types and preserves IDs across phases', () => {
  const samples = [
    ['{"type":"item.started","item":{"id":"compact_1","type":"context_compaction"}}',
      'context_compaction', 'compact_1', 'in_progress', {}],
    ['{"type":"item.completed","item":{"id":"compact_1","type":"ContextCompaction","before_tokens":54000,"afterTokens":8000}}',
      'context_compaction', 'compact_1', 'completed', { beforeTokens: 54000, afterTokens: 8000 }],
    ['{"type":"item.started","item":{"id":"item_0","type":"command_execution","command":"node --version","aggregated_output":"","exit_code":null,"status":"in_progress"}}',
      'command', 'item_0', 'in_progress', { command: 'node --version', output: '', exitCode: null }],
    ['{"type":"item.updated","item":{"id":"item_0","type":"command_execution","command":"node --version","aggregated_output":"v24","exit_code":null,"status":"in_progress"}}',
      'command', 'item_0', 'in_progress', { command: 'node --version', output: 'v24', exitCode: null }],
    ['{"type":"item.completed","item":{"id":"item_0","type":"command_execution","command":"node --version","aggregated_output":"v24.22.2\n","exit_code":0,"status":"completed"}}'.replace('\n', '\\n'),
      'command', 'item_0', 'completed', { command: 'node --version', output: 'v24.22.2\n', exitCode: 0 }],
    ['{"type":"item.completed","item":{"id":"item_1","type":"command_execution","status":"failed","exit_code":1}}',
      'command', 'item_1', 'failed', { command: '', output: '', exitCode: 1 }],
    ['{"type":"item.started","item":{"id":"item_2","type":"agent_message","text":"Partial"}}',
      'agent_message', 'item_2', 'in_progress', { text: 'Partial' }],
    ['{"type":"item.updated","item":{"id":"item_2","type":"agent_message","text":"Partial answer"}}',
      'agent_message', 'item_2', 'in_progress', { text: 'Partial answer' }],
    ['{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"Done"}}',
      'agent_message', 'item_2', 'completed', { text: 'Done' }],
    ['{"type":"item.completed","item":{"id":"item_3","type":"reasoning","text":"Check the version"}}',
      'reasoning', 'item_3', 'completed', { text: 'Check the version' }],
    ['{"type":"item.updated","item":{"id":"item_3","type":"reasoning","summary":["Check","Confirm"],"status":"completed"}}',
      'reasoning', 'item_3', 'completed', { text: 'Check\nConfirm' }],
    ['{"type":"item.completed","item":{"id":"item_4","type":"file_change","status":"completed","changes":[{"path":"src/a.js","kind":"update"},{"path":"src/b.js","kind":"add"},{"path":"old.js","kind":"delete"}]}}',
      'file_change', 'item_4', 'completed', { changes: [
        { path: 'src/a.js', kind: 'update' }, { path: 'src/b.js', kind: 'add' }, { path: 'old.js', kind: 'delete' },
      ] }],
    ['{"type":"item.started","item":{"id":"item_5","type":"mcp_tool_call","server":"docs","tool":"lookup","arguments":{"q":"node"},"result":null,"error":null,"status":"in_progress"}}',
      'tool_call', 'item_5', 'in_progress', {
        server: 'docs', tool: 'lookup', arguments: { q: 'node' }, result: null, error: null,
      }],
    ['{"type":"item.completed","item":{"id":"item_5","type":"mcp_tool_call","server":"docs","tool":"lookup","arguments":{"q":"node"},"result":{"content":[{"type":"text","text":"Found"}],"_meta":{"pages":1}},"error":null,"status":"completed"}}',
      'tool_call', 'item_5', 'completed', {
        server: 'docs', tool: 'lookup', arguments: { q: 'node' },
        result: '{"content":[{"type":"text","text":"Found"}],"_meta":{"pages":1}}', error: null,
      }],
    ['{"type":"item.completed","item":{"id":"item_6","type":"mcp_tool_call","server":"docs","tool":"lookup","arguments":null,"error":{"message":"offline"},"status":"failed"}}',
      'tool_call', 'item_6', 'failed', {
        server: 'docs', tool: 'lookup', arguments: null, result: null, error: { message: 'offline' },
      }],
    ['{"type":"item.completed","item":{"id":"item_7","type":"web_search","query":"Node documentation","action":{"type":"search","query":"Node documentation"}}}',
      'web_search', 'item_7', 'completed', { query: 'Node documentation' }],
    ['{"type":"item.started","item":{"id":"item_8","type":"todo_list","items":[{"text":"Check","completed":false}]}}',
      'todo_list', 'item_8', 'in_progress', { items: [{ text: 'Check', completed: false }] }],
    ['{"type":"item.updated","item":{"id":"item_8","type":"todo_list","items":[{"text":"Check","completed":true}]}}',
      'todo_list', 'item_8', 'in_progress', { items: [{ text: 'Check', completed: true }] }],
    ['{"type":"item.completed","item":{"id":"item_8","type":"todo_list","items":[{"text":"Check","completed":true}]}}',
      'todo_list', 'item_8', 'completed', { items: [{ text: 'Check', completed: true }] }],
    ['{"type":"item.completed","item":{"id":"item_9","type":"error","message":"invalid global instructions"}}',
      'system_log', 'item_9', 'failed', { level: 'error', text: 'invalid global instructions' }],
    ['{"type":"item.completed","item":{"id":"item_10","type":"collab_tool_call","tool":"wait"}}',
      'tool_call', 'item_10', 'completed', { server: 'subagent', tool: 'wait', result: null }],
    ['{"type":"item.completed","item":{"id":"item_11","type":"agent_message","phase":"commentary","text":"Working"}}',
      'agent_message', 'item_11', 'completed', { phase: 'commentary', text: 'Working' }],
    ['{"type":"item.completed","item":{"id":"item_12","type":"future_item"}}',
      'system_log', 'item_12', 'completed', {
        level: 'info', text: '[future_item] {"id":"item_12","type":"future_item"}',
      }],
  ];
  for (const [line, kind, itemId, status, data] of samples) {
    assert.deepEqual(parseCodexLine(line), [{ kind, itemId, status, data }], line);
  }
});

test('retains stdout diagnostics and safely handles unrecognized JSON envelopes', () => {
  for (const blank of ['', '  \t', '\r\n']) assert.deepEqual(parseCodexLine(blank), []);
  for (const [line, level] of [
    ['2026-12-04T00:00:00Z ERROR codex_models_manager: offline', 'error'],
    ['warning: config ignored', 'info'], ['{"type":', 'info'], ['null', 'info'],
    ['{"type":"item.started","item":null}', 'info'], ['{"type":"new.event"}', 'info'],
  ]) {
    assert.deepEqual(parseCodexLine(line), [{ kind: 'system_log', data: { text: line, level } }]);
  }
});

test('bounds output, text and serialized tool results with accurate truncation markers', () => {
  const text = '😀'.repeat(35_000);
  const parseItem = item => parseCodexLine(JSON.stringify({ type: 'item.completed', item }))[0].data;
  assert.equal(parseItem({ type: 'agent_message', text: 'x'.repeat(65_536) }).text.length, 65_536);
  for (const truncated of [
    parseItem({ type: 'reasoning', text }).text,
    parseItem({ type: 'agent_message', text }).text,
    parseItem({ type: 'command_execution', aggregated_output: text }).output,
    parseCodexLine(text)[0].data.text,
  ]) {
    const [prefix, marker] = truncated.split('\n');
    assert.ok(truncated.length <= 65_536 && truncated.length >= 65_534);
    assert.equal(marker, `... [truncated ${text.length - prefix.length} chars]`);
    assert.ok(!/[\uD800-\uDBFF]$/.test(prefix));
  }
  const result = parseItem({ type: 'mcp_tool_call', result: { text } }).result;
  assert.ok(result.length <= 16_384);
  assert.match(result, /^\{"text":".*\n\.\.\. \[truncated \d+ chars\]$/u);
  assert.ok(parseItem({ type: 'new_item', text }).text.length <= 4_096 + '[new_item] '.length);
});

test('normalizes file changes and returns the latest entry for each path', () => {
  const first = parseCodexLine(JSON.stringify({ type: 'item.completed', item: {
    type: 'file_change', changes: [null, {}, { path: '', kind: 'add' }, { path: 'a', kind: 'add' }, { path: 'b' }],
  } }))[0];
  assert.deepEqual(first.data.changes, [{ path: 'a', kind: 'add' }, { path: 'b', kind: 'update' }]);
  assert.deepEqual(extractChangedFiles([
    first,
    { kind: 'system_log', data: { changes: [{ path: 'irrelevant', kind: 'add' }] } },
    { kind: 'file_change', data: { changes: [{ path: 'a', kind: 'delete' }] } },
    { kind: 'file_change', data: { changes: null } },
  ]), [{ path: 'a', kind: 'delete' }, { path: 'b', kind: 'update' }]);
});
