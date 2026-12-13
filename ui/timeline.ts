import { eventFilters, formatItemDuration, prettifyCommand, renderMarkdown, updateOutputText, trimExpiredRows } from './ui-utils.js';
import { compact } from '../src/usage.js';

export interface TimelineEvent {
  seq: number;
  ts: number;
  kind: string;
  itemId?: string;
  status?: string;
  startedAt?: number;
  durationMs?: number;
  data: Record<string, any>;
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
}

export function setText(el: HTMLElement, value: string) {
  if (el.textContent !== value) el.textContent = value;
}

export function button(text: string, cls: string, onClick: () => void) {
  const btn = element('button', cls, text);
  btn.type = 'button';
  btn.addEventListener('click', onClick);
  return btn;
}

export function clockDuration(ms: number) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
}

type Row = {
  event: TimelineEvent; filters: string[]; node?: HTMLElement; expanded?: boolean; search?: string;
};
type Context = {
  file: (file: { path: string; kind: string }) => HTMLElement;
  copy: (value: string, target: HTMLElement) => void;
  changed: () => void;
};
type Run = {
  mode?: string;
  status: string; durationMs: number; startedAt: number; finishedAt: number | null; commandCount: number;
  activityPreview?: string; filesChanged: {path: string; kind: string}[]; finalOutput?: string; error?: string | null;
};

function isDialogue(event: TimelineEvent) {
  return event.kind === 'agent_message' || event.kind === 'user_steer';
}

// Each turn has its own item-id namespace. Closed rails retain the normalized
// events for search and export, without constructing command-output DOM trees.
export class Timeline {
  readonly rail = element('section', 'step-rail');
  readonly replies = element('div', 'reply-body replies');
  readonly toggle = button('', 'rail-toggle', () => {
    this.manualOpen = !this.isOpen;
    this.refreshVisibility();
    this.context.changed();
  });
  private railLabel = element('span', 'rail-label');
  private steps = element('div', 'rail-content');
  private fallback = element('div', 'markdown final-response');
  private error = element('div', 'turn-error');
  private finalText = '';
  private latestMessage = '';
  private separateReply = false;
  private rows = new Map<string, Row>();
  private sequence = new Map<number, Row>();
  private live = new Set<Row>();
  private counts = new Map<string, number>();
  private manualOpen?: boolean;
  private allExpanded?: boolean;
  private filter = 'all';
  private query = '';
  private latest = false;
  private run: Run;
  constructor(run: Run, private context: Context) {
    this.run = run;
    this.toggle.append(element('span', 'disclosure', '›'), this.railLabel);
    this.rail.append(this.toggle, this.steps);
    this.replies.append(this.fallback, this.error);
    this.replies.addEventListener('click', e => {
      const btn = (e.target as Element).closest<HTMLElement>('[data-copy-code]');
      if (btn) context.copy(btn.closest('.md-fence')!.querySelector('code')!.textContent || '', btn);
    });
  }

  get events() { return Array.from(this.rows.values(), row => row.event); }
  count(filter: string) {
    let total = this.counts.get(filter) || 0;
    if (this.separateReply && (filter === 'all' || filter === 'message')) total++;
    if (this.run.error && (filter === 'all' || filter === 'error')) total++;
    return total;
  }
  get isOpen() {
    return this.manualOpen ?? (!!this.query || this.filter !== 'all' || this.run.status === 'running' ||
      (this.latest && (this.run.mode === 'compact' || (!this.run.finalOutput && !!(this.run.commandCount || this.run.filesChanged.length)))));
  }
  private commandOpen(row: Row) {
    return row.expanded ?? this.allExpanded ?? (row.event.status === 'in_progress' || row.filters.includes('error'));
  }
  get hasClosedSteps() {
    if (!this.isOpen && this.count('activity')) return true;
    for (const row of this.rows.values()) {
      if (row.event.kind === 'command' && !this.commandOpen(row)) return true;
      if (row.event.kind === 'reasoning' && !(row.expanded ?? this.allExpanded)) return true;
    }
    return false;
  }
  get hasMatch() {
    if (!this.query) return this.count(this.filter) > 0 || !this.fallback.hidden;
    for (const row of this.rows.values()) if (this.matches(row)) return true;
    return !this.fallback.hidden || !this.error.hidden;
  }
  setFilter(filter: string, query: string) {
    if (this.filter === filter && this.query === query) return;
    this.filter = filter;
    this.query = query;
    if (query || filter !== 'all') this.manualOpen = undefined;
    this.refreshVisibility();
  }
  expandAll(open: boolean) {
    this.manualOpen = this.allExpanded = open;
    for (const row of this.rows.values()) {
      if (row.event.kind === 'command' || row.event.kind === 'reasoning') row.expanded = open;
      const disclosure = row.node?.querySelector('details');
      if (disclosure) disclosure.open = open;
    }
    this.refreshVisibility();
  }
  private matches(row: Row) {
    if (!row.filters.includes(this.filter)) return false;
    if (!this.query) return true;
    row.search ??= (row.event.kind + ' ' + JSON.stringify(row.event.data)).toLowerCase();
    return row.search.includes(this.query);
  }
  private account(row: Row, delta: number) {
    const keys = [...row.filters, isDialogue(row.event) ? 'reply' : 'activity'];
    if (row.event.kind === 'reasoning') keys.push('thought');
    for (const key of keys) this.counts.set(key, (this.counts.get(key) || 0) + delta);
  }
  private rowKey(event: TimelineEvent) {
    // A dedicated compaction turn has one operation. Its first bridge event
    // can arrive before the app-server assigns the native item ID.
    return this.run.mode === 'compact' && event.kind === 'context_compaction'
      ? 'compact-turn' : event.itemId || 'seq-' + event.seq;
  }
  update(run: Run, latest: boolean, events: TimelineEvent[], floor = 0) {
    const previousOpen = this.isOpen;
    this.run = run;
    this.latest = latest;
    let messagesChanged = false;
    for (const event of events) {
      if (['run_started', 'thread_started', 'turn_started', 'turn_completed', 'run_finished'].includes(event.kind)) continue;
      const key = this.rowKey(event);
      let row = this.rows.get(key);
      if (row) {
        if (row.event.seq >= event.seq) continue;
        this.sequence.delete(row.event.seq);
        this.account(row, -1);
      } else {
        row = { event, filters: [] };
        this.rows.set(key, row);
      }
      row.event = event;
      row.filters = eventFilters(event);
      row.search = undefined;
      this.sequence.set(event.seq, row);
      this.account(row, 1);
      if (event.status === 'in_progress') this.live.add(row);
      else this.live.delete(row);
      if (event.kind === 'agent_message') messagesChanged = true;
      this.draw(row, true);
    }
    trimExpiredRows(this.sequence, floor, (row: Row) => {
      this.account(row, -1);
      this.rows.delete(this.rowKey(row.event));
      this.live.delete(row);
      row.node?.remove();
      if (row.event.kind === 'agent_message') messagesChanged = true;
    });
    if (messagesChanged) {
      this.latestMessage = '';
      for (const row of this.rows.values()) if (row.event.kind === 'agent_message') this.latestMessage = row.event.data.text || '';
    }
    if (this.isOpen !== previousOpen) this.refreshVisibility();
    else this.updateFrame();
  }

  private updateFrame() {
    this.steps.hidden = !this.isOpen;
    this.toggle.setAttribute('aria-expanded', String(this.isOpen));
    this.rail.hidden = !this.count('activity') && this.run.status !== 'running';
    this.rail.classList.toggle('live', this.run.status === 'running');
    const text = this.run.finalOutput || '';
    const separateReply = !!text && text !== this.latestMessage;
    if (this.finalText !== text || this.separateReply !== separateReply) {
      this.finalText = text;
      this.separateReply = separateReply;
      this.fallback.innerHTML = separateReply ? renderMarkdown(text) : '';
    }
    this.fallback.hidden = !separateReply ||
      !['all', 'message'].includes(this.filter) || (!!this.query && !text.toLowerCase().includes(this.query));
    const error = this.run.error || '';
    setText(this.error, error);
    this.error.hidden = !error || !['all', 'error'].includes(this.filter) || (!!this.query && !error.toLowerCase().includes(this.query));
    this.tick(Date.now());
  }

  private refreshVisibility() {
    // Reinsert only on explicit filter/disclosure changes; telemetry updates
    // patch an existing row so selections and command scroll offsets survive.
    for (const row of this.rows.values()) this.draw(row, false);
    this.updateFrame();
  }

  private draw(row: Row, changed: boolean) {
    const reply = isDialogue(row.event);
    if (!reply && !this.isOpen) {
      row.node?.remove();
      row.node = undefined;
      return;
    }
    const match = this.matches(row);
    const fresh = !row.node;
    if (fresh) {
      row.node = element('article', reply ? 'step-message' : 'step-row');
      row.node.dataset.key = row.event.itemId || 'seq-' + row.event.seq;
      if (reply) this.replies.insertBefore(row.node, this.fallback);
      else this.steps.append(row.node);
    }
    row.node!.hidden = !match;
    const event = row.event;
    row.node!.dataset.seq = String(event.seq);
    if (event.kind === 'command') {
      this.command(row, match && this.commandOpen(row));
      return;
    }
    if (!changed && !fresh) return;
    const data = event.data;
    if (event.kind === 'user_steer') {
      const date = new Date(event.ts);
      const time = element('time', 'turn-time', date.toLocaleTimeString());
      time.dateTime = date.toISOString();
      const header = element('header', 'prompt-header');
      header.append(element('strong', 'sender sender-user', '用户实时插话 → GPT'), time);
      row.node!.className = 'steer-bubble';
      row.node!.replaceChildren(header, element('div', 'steer-text', data.text));
      return;
    }
    if (reply) {
      row.node!.className = 'step-message markdown';
      row.node!.innerHTML = renderMarkdown(data.text);
      return;
    }
    const head = element('div', 'step-head');
    const label = element('span', 'step-summary');
    const names: Record<string, string> = {file_change: '改动', reasoning: '思考', tool_call: '工具', web_search: '搜索', todo_list: '计划', context_compaction: '压缩'};
    head.append(element('span', 'step-tag', names[event.kind] || (data.level === 'error' ? '错误' : '日志')), label);
    row.node!.replaceChildren(head);
    if (event.kind === 'reasoning') {
      const details = element('details');
      details.open = row.expanded ?? this.allExpanded ?? false;
      const summary = element('summary', 'step-head clickable');
      summary.append(...Array.from(head.children));
      setText(label, '查看推理过程');
      details.append(summary, element('div', 'reasoning-text', data.text));
      details.addEventListener('toggle', () => {
        if (details.isConnected) {
          row.expanded = details.open;
          this.context.changed();
        }
      });
      row.node!.replaceChildren(details);
    } else if (event.kind === 'context_compaction') {
      const { beforeTokens, afterTokens, savedTokens } = data;
      if (beforeTokens != null && afterTokens != null) {
        setText(label, `${compact(beforeTokens)} → ${compact(afterTokens)} (已释放 ${compact(savedTokens ?? Math.max(0, beforeTokens - afterTokens))})`);
      } else {
        setText(label, event.status === 'completed' ? '上下文压缩完成' : this.run.status === 'running' ? '正在压缩上下文…' : '压缩已停止');
      }
    } else if (event.kind === 'file_change') {
      const changes = data.changes || [];
      setText(label, changes.length + ' 个文件');
      const files = element('div', 'file-change-list');
      for (const file of changes) files.append(this.context.file(file));
      row.node!.append(files);
    } else if (event.kind === 'tool_call') {
      setText(label, [data.server, data.tool].filter(Boolean).join('.') || '调用工具');
      if (data.error || data.result) {
        const value = data.error || data.result;
        row.node!.append(element('pre', 'tool-result', typeof value === 'string' ? value : JSON.stringify(value)));
      }
    } else if (event.kind === 'todo_list') {
      setText(label, (data.items || []).map((i: any) => (i.completed ? '☑ ' : '☐ ') + i.text).join('\n'));
    } else setText(label, String(data.query || data.text || ''));
    row.node!.classList.toggle('step-error', row.filters.includes('error'));
  }

  private command(row: Row, open: boolean) {
    const node = row.node!;
    let head = node.querySelector<HTMLButtonElement>('.step-head');
    if (!head) {
      head = button('', 'step-head clickable', () => {
        row.expanded = !this.commandOpen(row);
        this.command(row, row.expanded);
        this.context.changed();
      });
      head.append(element('span', 'step-tag', '›_'), element('span', 'step-summary'), element('span', 'exit-badge'));
      node.append(head);
    }
    const raw = String(row.event.data.command || '');
    head.title = raw;
    head.setAttribute('aria-expanded', String(open));
    setText(head.querySelector('.step-summary')!, prettifyCommand(raw));
    this.updateBadge(row, Date.now());
    let detail = node.querySelector<HTMLDivElement>('.cmd-detail');
    if (!open) { detail?.remove(); return; }
    if (!detail) {
      detail = element('div', 'cmd-detail');
      const actions = element('div', 'cmd-actions');
      const cmd = button('复制命令', 'micro-btn', () => this.context.copy(row.event.data.command, cmd));
      const out = button('复制输出', 'micro-btn', () => this.context.copy(row.event.data.output, out));
      actions.append(cmd, out);
      detail.append(element('code', 'raw-cmd'), actions);
      node.append(detail);
    }
    setText(detail.querySelector('.raw-cmd')!, raw);
    const output = String(row.event.data.output || '');
    let pre = detail.querySelector<HTMLPreElement>('pre');
    if (!output) { pre?.remove(); return; }
    if (!pre) {
      pre = element('pre', 'cmd-output');
      pre.append(document.createTextNode(''));
      detail.append(pre);
    }
    updateOutputText(pre.firstChild as Text, output);
  }

  private updateBadge(row: Row, now: number) {
    const badge = row.node?.querySelector<HTMLElement>('.exit-badge');
    if (!badge) return;
    const event = row.event;
    const pending = event.status === 'in_progress';
    const failed = row.filters.includes('error');
    const active = pending && this.run.status === 'running';
    const duration = pending ? (this.run.finishedAt || now) - (event.startedAt ?? event.ts) : event.durationMs;
    const state = active ? '执行中' : pending ? '已停止' : event.data.exitCode != null ? 'exit ' + event.data.exitCode : failed ? '失败' : '完成';
    badge.classList.toggle('fail', failed);
    setText(badge, [state, formatItemDuration(duration)].filter(Boolean).join(' · '));
  }

  tick(now: number) {
    let current: TimelineEvent | undefined;
    for (const row of this.live) {
      if (row.event.kind === 'command' && !row.node?.hidden) this.updateBadge(row, now);
      if (!current || current.seq < row.event.seq) current = row.event;
    }
    let summary: string;
    if (this.run.status === 'running') {
      const action = current?.kind === 'command' ? prettifyCommand(current.data.command) :
        current?.data.tool || current?.data.query || this.run.activityPreview || '等待下一步';
      summary = '执行中 · ' + action + (current ? ' (' + Math.floor(Math.max(0, now - (current.startedAt ?? current.ts)) / 1000) + 's)' : '');
    } else {
      const thoughts = this.count('thought');
      summary = ['执行过程', this.run.commandCount && this.run.commandCount + ' 条命令',
        this.run.filesChanged.length && '改动 ' + this.run.filesChanged.length + ' 个文件',
        thoughts && '思考 ' + thoughts + ' 次', clockDuration(this.run.durationMs)].filter(Boolean).join(' · ');
    }
    setText(this.railLabel, summary);
    return summary;
  }
}
