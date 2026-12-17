// Only the explicitly supported Markdown constructs can introduce HTML.
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => entities[char]);
}

function inlineMarkdown(escaped) {
  return escaped.replace(/\x60([^\x60\n]+)\x60|\*\*([^*\n]+)\*\*/g, (_, code, bold) =>
    code === undefined ? '<strong>' + bold + '</strong>' : '<code>' + code + '</code>');
}

function tableCells(line) {
  const cells = line.trim().split(/(?<!\\)\|/);
  if (!cells[0]) cells.shift();
  if (!cells.at(-1)) cells.pop();
  return cells.map(cell => cell.trim().replace(/\\\|/g, '|'));
}

function renderMarkdown(raw) {
  const lines = escapeHtml(raw).replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let list = '';
  let cellBudget = 4096;
  function endList() {
    if (list) html.push('</' + list + '>');
    list = '';
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const bullet = /^\s*(?:([-*+])|\d+[.)])\s+(.+)$/.exec(line);
    if (bullet) {
      const type = bullet[1] ? 'ul' : 'ol';
      if (type !== list) {
        endList();
        list = type;
        html.push('<' + type + '>');
      }
      html.push('<li>' + inlineMarkdown(bullet[2]) + '</li>');
      continue;
    }
    endList();
    if (!line.trim()) continue;
    const fence = /^\s*(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const code = [];
      const close = new RegExp('^\\s*' + fence[1][0] + '{' + fence[1].length + ',}\\s*$');
      while (++i < lines.length && !close.test(lines[i])) code.push(lines[i]);
      const lang = fence[2].trim().split(/\s/)[0] || 'code';
      html.push('<div class="md-fence"><div class="code-head"><span>' + lang +
        '</span><button class="micro-btn" data-copy-code type="button">复制代码</button></div><pre><code>' +
        code.join('\n') + '</code></pre></div>');
      continue;
    }
    if (/^\s*&gt;/.test(line)) {
      html.push('<blockquote>');
      do {
        html.push('<p>' + inlineMarkdown(lines[i].replace(/^\s*&gt; ?/, '')) + '</p>');
      } while (/^\s*&gt;/.test(lines[i + 1]) && ++i);
      html.push('</blockquote>');
      continue;
    }
    if (/^\s*-{3,}\s*$/.test(line)) {
      html.push('<hr>');
      continue;
    }
    if (cellBudget && line.includes('|') && lines[i + 1]?.includes('|')) {
      const separators = tableCells(lines[i + 1]);
      if (separators.length && separators.length <= cellBudget && separators.every(s => /^:?-+:?$/.test(s))) {
        const headers = tableCells(line);
        if (headers.length === separators.length) {
          // Alignment is selected from constants. All cell contents were escaped above.
          const align = separators.map(s => s.endsWith(':')
            ? s.startsWith(':') ? ' align="center"' : ' align="right"' : '');
          const row = (cells, tag) => {
            cellBudget -= headers.length;
            html.push('<tr>');
            for (let j = 0; j < headers.length; j++) {
              html.push('<' + tag + align[j] + '>' + inlineMarkdown(cells[j] || '') + '</' + tag + '>');
            }
            html.push('</tr>');
          };
          html.push('<div class="md-table-wrap"><table><thead>');
          row(headers, 'th');
          html.push('</thead><tbody>');
          i++;
          while (cellBudget >= headers.length && lines[i + 1]?.includes('|') &&
                 !/^\s*(?:\x60{3}|~{3}|&gt;|#)/.test(lines[i + 1])) {
            row(tableCells(lines[++i]), 'td');
          }
          html.push('</tbody></table></div>');
          continue;
        }
      }
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const tag = 'h' + heading[1].length;
      html.push('<' + tag + '>' + inlineMarkdown(heading[2]) + '</' + tag + '>');
    } else html.push('<p>' + inlineMarkdown(line) + '</p>');
  }
  endList();
  return html.join('');
}

function prettifyCommand(raw) {
  const full = String(raw ?? '').trim();
  const launch = /^(?:&\s+)?(?:"([^"]+)"|'([^']+)'|(\S+))\s+([\s\S]+)$/.exec(full);
  if (!launch) return full;
  const exe = (launch[1] || launch[2] || launch[3]).split(/[\\/]/).pop().toLowerCase();
  const posix = ['sh', 'bash', 'zsh', 'env'].includes(exe);
  let command;
  if (/^(pwsh|powershell)(\.exe)?$/.test(exe)) {
    command = /^(?:(?:-noprofile|-nologo|-noninteractive|-noni|-nop|-nol|-sta|-mta)\s+|-(?:executionpolicy|ep|windowstyle|w)\s+\S+\s+)*-(?:command|c)\s+([\s\S]+)$/i.exec(launch[4]);
  } else if (/^cmd(\.exe)?$/.test(exe)) {
    command = /^(?:\/(?:d|s|q|a|u|v:(?:on|off)|e:(?:on|off))\s+)*\/c\s+([\s\S]+)$/i.exec(launch[4]);
  } else if (['sh', 'bash', 'zsh'].includes(exe)) {
    command = /^-(?:lc|cl|c)\s+([\s\S]+)$/.exec(launch[4]);
  } else if (exe === 'env') {
    command = /^(?:bash|zsh|sh)\s+-(?:lc|cl|c)\s+([\s\S]+)$/.exec(launch[4]);
  }
  if (!command) return full;
  const inner = command[1].trim();
  if (posix) {
    // Decode one quoted shell word, including the '"'"' sequence emitted for
    // a literal apostrophe. Leave raw multi-argument text as it was logged.
    if (/^(?:'[^']*'|"'"|\\')+$/.test(inner)) {
      return inner.match(/'[^']*'|"'"|\\'/g).map(word => word.startsWith("'") ? word.slice(1, -1) : "'").join('');
    }
    if (/^"(?:[^"\\]|\\[\s\S])*"$/.test(inner)) return inner.slice(1, -1).replace(/\\(["\\$])/g, '$1');
    return inner;
  }
  // Strip a single enclosing argument only; '"foo" "bar"' is two arguments.
  if (/^'(?:(?:'')|[^'])*'$/.test(inner)) return inner.slice(1, -1).replace(/''/g, "'");
  if (/^"(?:[^"\\]|\\[\s\S])*"$/.test(inner)) return inner.slice(1, -1);
  return inner;
}

function formatItemDuration(ms) {
  if (!Number.isFinite(ms)) return '';
  return Number((Math.max(0, ms) / 1000).toFixed(1)) + 's';
}

const { cacheHitRate, compact, formatContextSummary, formatUsage } = require('../src/usage.js');
const { contextTarget } = require('./threads.js');

function formatContextUsage(context, usage) {
  const rate = cacheHitRate(usage);
  const label = context ? `上下文 ${context.usedPercent}% · ${compact(context.usedTokens)} / ${compact(context.windowTokens)}`
    : '上下文 待统计';
  return label + (rate != null ? ` · 缓存 ${rate}%` : '')
    + (context?.compactionCount > 0 ? ` · 已压缩 ${context.compactionCount} 次` : '');
}

function contextRemindText(run) {
  const { context, threadId } = run || {};
  if (!threadId || run.ephemeral || !context) return '';
  if (context.handoffRecommended) {
    return `Codex thread ${threadId} has already been compacted ${context.compactionCount}x and is at ${context.usedPercent}% context. `
      + 'Please write a concise handoff summary covering edits, files, constraints, remaining work and verification, '
      + 'then start a fresh Codex thread with it (omit resume_thread_id) instead of compacting again.';
  }
  if (!['warn', 'critical'].includes(context.status)) return '';
  return `Codex thread ${threadId} is at ${context.usedPercent}% context (${compact(context.usedTokens)}/${compact(context.windowTokens)}). `
    + `Please prioritize calling codex_compact(${JSON.stringify({ thread_id: threadId })}) before sending further resumed turns.`;
}

function speedLabel(tier) {
  switch (tier) {
    case 'auto': return '自动';
    case 'default': return '标准';
    case 'priority': return '快速';
    case 'ultrafast': return '超快';
    default: return '速度未记录';
  }
}

function formatRunConfig({ model, reasoningEffort, serviceTier }) {
  return [model || '模型未记录', reasoningEffort || '强度未记录', speedLabel(serviceTier)].join(' · ');
}

// Output snapshots may rewrite just a progress counter or a carriage-return line.
// Keeping both common ends intact preserves DOM Range endpoints in those regions.
function updateOutputText(node, output) {
  const previous = node.data;
  if (previous === output) return;
  if (output.startsWith(previous)) {
    node.appendData(output.slice(previous.length));
    return;
  }
  let start = 0;
  const shorter = Math.min(previous.length, output.length);
  while (start < shorter && previous.charCodeAt(start) === output.charCodeAt(start)) start++;
  let suffix = 0;
  while (suffix < shorter - start &&
      previous.charCodeAt(previous.length - suffix - 1) === output.charCodeAt(output.length - suffix - 1)) suffix++;
  node.replaceData(start, previous.length - start - suffix, output.slice(start, output.length - suffix));
}

function fileUri(cwd, path) {
  const absolute = /^(?:[a-z]:[\\/]|[\\/]{2}|\/)/i.test(path) ? path : cwd.replace(/[\\/]+$/, '') + '/' + path;
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(absolute);
  const normalized = windows ? absolute.replace(/\\/g, '/') : absolute;
  const encode = parts => parts.map(encodeURIComponent).join('/');
  if (/^[a-z]:\//i.test(normalized)) return 'file:///' + normalized.slice(0, 3) + encode(normalized.slice(3).split('/'));
  if (normalized.startsWith('//')) return 'file://' + encode(normalized.slice(2).split('/'));
  return 'file://' + encode(normalized.split('/'));
}

// Each new event is inserted in cursor order. Updated items move to the end,
// so pruning an old prefix never visits the rest of the visible timeline.
function trimExpiredRows(latestBySequence, firstRetainedSeq, remove) {
  for (const [seq, row] of latestBySequence) {
    if (seq >= firstRetainedSeq) break;
    latestBySequence.delete(seq);
    remove(row);
  }
}

function eventFilters(event) {
  const tags = ['all'];
  if (['command', 'tool_call'].includes(event.kind)) tags.push('command');
  if (['agent_message', 'user_steer', 'reasoning'].includes(event.kind)) tags.push('message');
  if (event.kind === 'file_change') tags.push('file');
  if (event.status === 'failed' || event.data.level === 'error' || event.data.error ||
      (event.kind === 'command' && event.data.exitCode != null && event.data.exitCode !== 0) ||
      (event.kind === 'run_finished' && ['failed','timed_out'].includes(event.data.status))) tags.push('error');
  return tags;
}

function exportMarkdown(run, events, level = 1, title = run.title) {
  function fenced(value) {
    const str = String(value ?? '');
    const length = (str.match(/\x60+/g) || []).reduce((max, ticks) => Math.max(max, ticks.length + 1), 3);
    const fence = String.fromCharCode(96).repeat(length);
    return fence + '\n' + str + '\n' + fence;
  }
  const heading = '#'.repeat(level);
  const section = heading + '# ';
  const lines = [heading + ' ' + title, '', '- Run: ' + run.runId, '- Status: ' + run.status,
    '- Model: ' + (run.model || '未记录'), '- Effort: ' + (run.reasoningEffort || '未记录'),
    '- Speed / 速度: ' + (run.serviceTier ? run.serviceTier + '（' + speedLabel(run.serviceTier) + '）' : '未记录'),
    '- Mode: ' + run.mode + ' · ' + run.sandbox,
    '- Workspace: ' + run.cwd, '- Duration: ' + formatItemDuration(run.durationMs)];
  if (run.threadId) lines.push('- Thread: ' + run.threadId);
  if (run.resumedFromThreadId) lines.push('- Resumed from: ' + run.resumedFromThreadId);
  if (run.usage) lines.push('- Tokens: ' + formatUsage(run.usage));
  if (run.context) lines.push('- ' + formatContextSummary(run.context));
  lines.push('', section + (run.trigger === 'user' ? 'Prompt · 用户 → GPT' : 'Prompt'), '', fenced(run.prompt), '', section + 'Commands');
  for (const e of events) if (e.kind === 'command') {
    const state = e.data.exitCode != null ? 'exit ' + e.data.exitCode : e.status;
    lines.push('', heading + '## ' + [state, formatItemDuration(e.durationMs)].filter(Boolean).join(' · '), '',
      fenced(e.data.command), '', fenced(e.data.output));
  }
  lines.push('', section + 'Changed files', '', ...(run.filesChanged || []).map(f => '- ' + f.kind + ' · ' + f.path));
  if (run.error) lines.push('', section + 'Error', '', fenced(run.error));
  const messages = [];
  for (const { kind, data } of events) {
    if (kind === 'user_steer') messages.push('**用户实时插话 → GPT**\n\n' + fenced(data.text));
    if (kind === 'agent_message' && data.text && data.text !== run.finalOutput) messages.push(data.text);
  }
  if (messages.length) lines.push('', section + 'Commentary', '', messages.join('\n\n'));
  lines.push('', section + 'Final answer', '', run.finalOutput || run.stderr || '—');
  return lines.join('\n');
}

function buildThreadReport(turns) {
  if (!turns.length) return '';
  const named = turns.findLast(({ run }) => run.conversationTitle?.trim());
  const title = named?.run.conversationTitle || turns[0].run.title;
  const sections = turns.map(({ run, events }, i) =>
    exportMarkdown(run, events, 2, '第 ' + (i + 1) + ' 轮 · ' + run.title));
  return ['# ' + title, ...sections].join('\n\n');
}

const clip = (s, n) => s && s.length > n ? s.slice(0, n - 1) + '…' : s;

function buildHandoffPrompt(turns) {
  if (!turns?.length) return '';
  const runs = turns.map(turn => turn.run || turn);
  const latest = runs.at(-1);
  const active = runs.findLast(run => run.status === 'running');
  const { threadId, context } = contextTarget({ turns: runs, active, latest });
  const title = runs.findLast(run => run.conversationTitle?.trim())?.conversationTitle || runs[0].title;
  const lines = ['# Codex handoff', '', 'Continue this task in a fresh Codex thread (omit resume_thread_id).',
    'Check the current changes and verification results before continuing the remaining work.', '',
    '- Task: ' + clip(title || 'Codex', 160), '- Workspace: ' + ((active || latest).cwd || runs[0].cwd || '—')];
  if (threadId) lines.push('- Previous thread: ' + threadId);
  if (context) lines.push('- ' + formatContextSummary(context));

  const files = new Set(runs.flatMap(run => (run.filesChanged || []).map(file => file.path)).filter(Boolean));
  if (files.size) lines.push('', '## Changed files', '', clip(Array.from(files, path => '- ' + path).join('\n'), 1200));
  lines.push('', '## Recent turns', '');
  for (const run of runs.slice(-3)) {
    lines.push('- ' + clip(run.title || run.runId || 'Codex', 160) + (run.status ? ' · ' + run.status : ''));
  }
  const answer = runs.findLast(run => run.mode !== 'compact' && run.finalOutput?.trim())?.finalOutput;
  if (answer) lines.push('', '## Latest answer', '', '> ' + clip(answer.trim(), 1200).replace(/\r?\n/g, '\n> '));
  return lines.join('\n');
}

function modelContext(run) {
  const files = (run.filesChanged || []).map(f => f.kind + ' ' + f.path).join('\n');
  return ['Codex · ' + clip(run.title, 160), run.runId + ' · ' + run.status, formatRunConfig(run),
    files && 'Files:\n' + clip(files, 1200), run.error && 'Error:\n' + clip(run.error, 1000),
    clip(run.finalOutput || run.stderr, 2200)].filter(Boolean).join('\n\n');
}

module.exports = { escapeHtml, renderMarkdown, prettifyCommand, formatItemDuration, formatUsage, cacheHitRate, formatContextUsage,
  contextRemindText, speedLabel, formatRunConfig, fileUri, toFileUri: fileUri, eventFilters, exportMarkdown, buildThreadReport,
  buildHandoffPrompt, modelContext, updateOutputText, trimExpiredRows };
