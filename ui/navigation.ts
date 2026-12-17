import { groupThreads, groupWorkspaces, contextTarget } from './threads.js';
import { formatRunConfig } from './ui-utils.js';
import { button, element, setText, clockDuration } from './timeline';
import type { RunSummary } from './turn';
import { conversationScopeKey } from '../src/workspace-key.js';

function overrideDot() {
  const dot = element('span', 'override-dot');
  dot.title = '已设置独立派发配置';
  dot.setAttribute('aria-label', dot.title);
  return dot;
}

export interface Thread {
  id: string; title: string; cwd: string; workspaceKey: string; workspaceName: string; turns: RunSummary[];
  active: RunSummary | null; activeRuns: RunSummary[]; latest: RunSummary; external: boolean;
}
export function primary(thread: Thread) { return thread.active || thread.latest; }
function setContextPill(pill: HTMLElement, context: RunSummary['context']) {
  pill.hidden = !context || (context.status === 'normal' && !context.handoffRecommended);
  if (!context || pill.hidden) return;
  pill.dataset.status = context.handoffRecommended ? 'critical' : context.status;
  setText(pill, context.handoffRecommended ? '换新' : context.usedPercent + '%');
  pill.title = '上下文用量 ' + context.usedPercent + '%' + (context.handoffRecommended ? ' · 建议交接开新对话' : '');
  pill.setAttribute('aria-label', pill.title);
}

export class Navigation {
  threads: Thread[] = [];
  private workspace = '';
  private selected?: Thread;
  private collapsed = new Set<string>();
  private sidebarKey = '';
  private sidebar = document.getElementById('sidebar-list')!;
  private folder = document.querySelector<HTMLTemplateElement>('#folder-icon')!.content;
  private strip = document.getElementById('active-runs-strip')!;
  private active = document.getElementById('active-runs-list')!;
  private select = document.getElementById('run-select') as HTMLSelectElement;
  private filters = Array.from(document.querySelectorAll<HTMLSelectElement>('.workspace-filter'));
  private cards = new Map<string, HTMLButtonElement>();
  private clockNodes: { node: HTMLElement; start: number }[] = [];

  private overrides = { workspaces: [] as string[], conversations: [] as string[] };

  constructor(private selectRun: (id: string) => void, filterChanged: () => void) {
    this.select.addEventListener('change', () => selectRun(this.select.value));
    for (const filter of this.filters) filter.addEventListener('change', () => {
      this.workspace = filter.value;
      const current = this.selected;
      const first = this.visible[0];
      if (first && this.workspace && current?.workspaceKey !== this.workspace) selectRun(primary(first).runId);
      else filterChanged();
    });
  }
  get workspaceKey() { return this.workspace; }
  setOverrides(keys?: typeof this.overrides) {
    if (!Array.isArray(keys?.workspaces) || !Array.isArray(keys?.conversations)) {
      keys = { workspaces: [], conversations: [] };
    }
    if (JSON.stringify(keys) === JSON.stringify(this.overrides)) return;
    this.overrides = keys;
    this.sidebarKey = '';
    this.render(this.selected);
  }
  get visible() { return this.workspace ? this.threads.filter(t => t.workspaceKey === this.workspace) : this.threads; }
  find(runId?: string | null) { return this.threads.find(t => t.turns.some(r => r.runId === runId)); }
  load(runs: RunSummary[]) { this.threads = groupThreads(runs); }
  reveal(thread: Thread) {
    if (this.workspace && this.workspace !== thread.workspaceKey) this.workspace = '';
  }

  render(current?: Thread) {
    this.selected = current;
    const live = this.threads.filter(t => t.active);
    const groups = groupWorkspaces(this.threads);
    if (!groups.some(g => g.key === this.workspace)) this.workspace = '';
    const visible = this.visible;
    const visibleLive = visible.filter(t => t.active);
    const key = JSON.stringify([current?.id, this.workspace, this.threads.map(t => {
      const r = primary(t);
      const { context } = contextTarget(t);
      return [t.id, t.title, t.cwd, t.turns.length, r.runId, r.threadId, r.conversationId, r.status, r.finishedAt, r.model, r.reasoningEffort, r.serviceTier, t.external,
        context?.handoffRecommended, context?.status === 'normal' && !context.handoffRecommended ? null : context?.usedPercent];
    })]);
    if (key !== this.sidebarKey) {
      this.sidebarKey = key;
      this.clockNodes = [];
      this.sidebar.replaceChildren();
      this.select.replaceChildren();
      for (const select of this.filters) {
        select.replaceChildren(new Option('全部工作区 (' + this.threads.length + ')', ''));
        for (const group of groups) {
          const opt = new Option(group.name + ' (' + group.threads.length + ')', group.key);
          opt.title = group.cwd;
          select.append(opt);
        }
        select.value = this.workspace;
      }
      const pinned = '运行中 (' + visibleLive.length + ')';
      this.sidebar.append(element('h2', 'sidebar-group', pinned));
      if (visibleLive.length) {
        const options = element('optgroup');
        options.label = pinned;
        this.select.append(options);
        visibleLive.forEach(t => this.choice(t, this.sidebar, options, true));
      }
      for (const group of groups) {
        if (this.workspace && group.key !== this.workspace) continue;
        const section = element('details', 'workspace-group');
        section.open = !this.collapsed.has(group.key);
        section.addEventListener('toggle', () => {
          if (!section.isConnected) return;
          if (section.open) this.collapsed.delete(group.key); else this.collapsed.add(group.key);
        });
        const label = element('summary', 'workspace-name');
        label.title = group.cwd;
        label.append(this.folder.cloneNode(true), element('span', 'workspace-label', group.name), element('span', 'group-count', String(group.threads.length)));
        if (this.overrides.workspaces.includes(group.key)) label.append(overrideDot());
        section.append(label);
        const options = element('optgroup');
        options.label = group.name + ' (' + group.threads.length + ')';
        this.select.append(options);
        for (const thread of group.threads) this.choice(thread, section, options, false);
        this.sidebar.append(section);
      }
      if (!visible.length) {
        this.select.append(new Option('暂无对话', ''));
        this.sidebar.append(element('p', 'sidebar-empty', '暂无历史对话'));
      }
      this.select.disabled = !visible.length;
      this.select.value = current ? primary(current).runId : '';
    }
    const activeIds = new Set(live.map(t => t.id));
    for (const [id, card] of this.cards) if (!activeIds.has(id)) { card.remove(); this.cards.delete(id); }
    this.strip.hidden = !live.length;
    setText(document.getElementById('active-runs-label')!, '运行中 (' + live.length + ')');
    live.forEach((thread, i) => {
      const r = thread.active!;
      let card = this.cards.get(thread.id);
      if (!card) {
        card = button('', 'active-run', () => {
          const current = this.threads.find(t => t.id === thread.id);
          if (current) { this.reveal(current); this.selectRun(primary(current).runId); }
        });
        const heading = element('span', 'active-heading');
        heading.append(element('span', 'active-workspace'), element('span', 'active-title'));
        const byline = element('span', 'active-byline');
        byline.append(element('span', 'turn-count'), element('span', 'context-pill'), element('span', 'source-badge', '外部 CLI'), element('span', 'active-preview'));
        card.append(element('span', 'status-dot running'), heading, element('time', 'active-timer'), element('span', 'active-config'), byline);
        this.cards.set(thread.id, card);
      }
      if (this.active.children[i] !== card) this.active.insertBefore(card, this.active.children[i] || null);
      card.dataset.startedAt = String(r.startedAt);
      card.setAttribute('aria-pressed', String(thread.id === current?.id));
      setText(card.querySelector('.active-title')!, thread.title);
      setText(card.querySelector('.active-workspace')!, thread.workspaceName);
      const config = formatRunConfig(r);
      setText(card.querySelector('.active-config')!, config);
      setText(card.querySelector('.turn-count')!, thread.turns.length + ' 轮');
      setContextPill(card.querySelector<HTMLElement>('.context-pill')!, contextTarget(thread).context);
      setText(card.querySelector('.active-preview')!, r.activityPreview || '等待下一步');
      card.querySelector<HTMLElement>('.source-badge')!.hidden = r.source !== 'external';
      card.title = [thread.cwd, thread.title, config, r.activityPreview].filter(Boolean).join('\n');
      const preview = this.sidebar.querySelector<HTMLElement>('[data-active-index="' + visibleLive.indexOf(thread) + '"]');
      if (preview) setText(preview, r.activityPreview || '等待下一步');
    });
    this.tick(Date.now());
  }

  private choice(thread: Thread, parent: HTMLElement, options: HTMLOptGroupElement, pinned: boolean) {
    const run = primary(thread);
    const config = formatRunConfig(run);
    const opt = new Option(thread.title + ' · ' + thread.turns.length + ' 轮' + (pinned ? ' · ' + thread.workspaceName : '') + ' · ' + config, run.runId);
    options.append(opt);
    const row = button('', 'sidebar-item', () => this.selectRun(run.runId));
    row.title = thread.title + '\n' + config;
    row.setAttribute('aria-current', String(thread.id === this.selected?.id));
    const top = element('span', 'sidebar-item-top');
    const pill = element('span', 'context-pill');
    setContextPill(pill, contextTarget(thread).context);
    top.append(element('span', 'status-dot ' + run.status), element('span', 'sidebar-item-title', thread.title),
      pill, element('span', 'turn-count', thread.turns.length + ' 轮'));
    const threadId = run.threadId || run.resumedFromThreadId;
    const conversationId = run.conversationId || thread.turns.findLast(r => r.conversationId && !r.ephemeral)?.conversationId;
    const key = conversationScopeKey({ workspaceKey: thread.workspaceKey, conversationId, threadId });
    const alias = conversationScopeKey({ threadId });
    if ((key && this.overrides.conversations.includes(key)) || (alias && this.overrides.conversations.includes(alias))) {
      top.insertBefore(overrideDot(), pill);
    }
    const meta = element('span', 'sidebar-item-sub');
    if (pinned) meta.append(element('span', 'sidebar-workspace', thread.workspaceName));
    else meta.append(element('span', 'sidebar-config', config));
    const timer = element('time', 'sidebar-time', clockDuration(run.durationMs));
    timer.title = new Date(run.startedAt).toLocaleString();
    if (run.status === 'running') this.clockNodes.push({node: timer, start: run.startedAt});
    meta.append(timer);
    row.append(top, meta);
    if (pinned) {
      row.append(element('span', 'sidebar-config', config));
      const preview = element('span', 'sidebar-preview', run.activityPreview || '等待下一步');
      preview.dataset.activeIndex = String(this.visible.filter(t => t.active).indexOf(thread));
      row.append(preview);
    }
    if (thread.external) row.append(element('span', 'source-badge', '外部 CLI'));
    parent.append(row);
  }
  tick(now: number) {
    for (const card of this.cards.values()) setText(card.querySelector('.active-timer')!, clockDuration(now - Number(card.dataset.startedAt)));
    for (const { node, start } of this.clockNodes) setText(node, clockDuration(now - start));
  }
}
