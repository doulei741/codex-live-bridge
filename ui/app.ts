import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { looseObject, boolean, optional } from 'zod/mini';
import { button, clockDuration, element, setText, type TimelineEvent } from './timeline';
import { setupSettings, type SettingsSummary, type SettingsResult } from './settings';
import { setupComposer, type QueuedMessage, type SendResult } from './composer';
import { PollLoop } from './poll-loop.js';
import { buildHandoffPrompt, buildThreadReport, contextRemindText, fileUri, formatContextUsage, modelContext } from './ui-utils.js';
import { compact } from '../src/usage.js';
import { Navigation, primary, type Thread } from './navigation';
import { contextTarget } from './threads.js';
import { Turn, type RunSummary, type RunDetail, type FileChange } from './turn';
import { demoCompact, demoHistory } from './demo';
import { setupQuota, type Quota } from './quota';

const ToggleAuxPaneResultSchema = looseObject({ isError: optional(boolean()) });
type Page = {
  threadTurns?: (Pick<RunDetail, 'runId' | 'prompt' | 'finalOutput' | 'error'> & Partial<RunSummary>)[]; quota?: Quota | null;
  settingsSummary?: SettingsSummary; queuedMessages?: QueuedMessage[]; runs: RunSummary[]; selectedRun: RunDetail | null; events: TimelineEvent[];
  nextSeq: number; hasMore?: boolean; firstRetainedSeq?: number; hostSupportsAuxPane?: boolean; resetCursor?: boolean;
};
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const title = $('run-title');
const viewport = $('stream-viewport');
const stream = $('timeline');
const kill = $<HTMLButtonElement>('btn-kill');
const search = $<HTMLInputElement>('search-input');
const expand = $<HTMLButtonElement>('btn-expand-all');
const compactButton = $<HTMLButtonElement>('btn-compact');
const handoffButton = $<HTMLButtonElement>('btn-handoff');
const remindButton = $<HTMLButtonElement>('btn-remind-compact');
const pendingCompactions = new Set<string>();
let compactError: { threadId: string; message: string } | undefined;
const filters = Array.from(document.querySelectorAll<HTMLButtonElement>('.filter-pill'));
const app = new App({ name: 'Codex Bridge', version: '2.0.0' }, {});
const nav = new Navigation(id => selectRun(id, true), () => { render(); refresh(); });
const views = new Map<string, Turn>();
let selectedId: string | null = null;
let current: Thread | undefined;
let runs: RunSummary[] = [];
let pinned = false;
let lastLive: string | undefined;
let connected = false;
let demo: ReturnType<typeof demoHistory> | undefined;
let hostSupportsAuxPane = false;
let stopping: string | null = null;
let filter = 'all';
let query = '';
let autoScroll = true;
let frame = 0;
let timer: number | undefined;
async function appTool(name: string, args: Record<string, unknown>) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res.isError || !res.structuredContent) {
    const reason = res.content?.find(part => part.type === 'text');
    throw new Error(reason?.type === 'text' ? reason.text : '操作失败，请重试');
  }
  return res.structuredContent;
}
const quota = setupQuota(async () => demo ? demo.refreshQuota() : (await appTool('app_refresh_quota', {})).quota as Quota);
const composer = setupComposer({
  send: async args => demo ? demo.send(args) : await appTool('app_send_message', args) as SendResult,
  cancel: async id => {
    if (demo) return demo.queue.delete(id);
    return !!(await appTool('app_cancel_queued', { queue_id: id })).cancelled;
  },
  refresh: started => {
    if (started) {
      if (!runs.some(r => r.runId === started.runId)) runs = [started, ...runs];
      nav.load(runs);
      selectRun(started.runId, true);
    } else if (demo) render();
    else refresh();
    if (demo || started) viewport.scrollTop = viewport.scrollHeight;
  },
});
const settings = setupSettings(async (target, patch) => {
  if (demo) return demo.settings(target, demo.pages.get(target.run_id || '')?.detail, patch);
  const res = await app.callServerTool({ name: patch ? 'app_update_settings' : 'app_get_settings',
    arguments: { ...target, ...patch } });
  if (res.isError || !res.structuredContent) throw new Error('宿主未返回设置');
  return res.structuredContent as SettingsResult;
}, (keys, model) => { nav.setOverrides(keys); composer.setModel(model); });

const feedbackTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
function feedback(el: HTMLElement, message: string) {
  if (!el.dataset.originalLabel) el.dataset.originalLabel = el.textContent || '';
  clearTimeout(feedbackTimers.get(el));
  el.textContent = message;
  feedbackTimers.set(el, setTimeout(() => {
    el.textContent = el.dataset.originalLabel || '';
    delete el.dataset.originalLabel;
  }, 1400));
}

async function copyText(value: string, target?: HTMLElement) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const ta = element('textarea', 'clipboard-input');
    const previous = document.activeElement as HTMLElement;
    ta.value = value;
    document.body.append(ta);
    ta.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch { /* Clipboard permission denied. */ }
    ta.remove();
    previous?.focus({ preventScroll: true });
    if (!copied) {
      if (target) feedback(target, '复制失败');
      return;
    }
  }
  if (target) feedback(target, '已复制');
}


function fileChip(f: FileChange, cwd: string, card = false) {
  const supported = connected && (hostSupportsAuxPane || !!app.getHostCapabilities()?.experimental?.['com.google.antigravity/toggle-aux-pane']);
  const chip = button(card ? '打开' : '', card ? 'micro-btn open-file' : 'file-chip', async () => {
    if (supported) {
      try {
        const result = await app.request({
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri: fileUri(cwd, f.path) },
        }, ToggleAuxPaneResultSchema);
        if (!result.isError) return;
      } catch { /* A host can withdraw the extension or reject a file URI. */ }
    }
    await copyText(f.path, card ? chip : undefined);
  });
  chip.title = (supported ? '打开文件 ' : '复制文件路径 ') + f.path;
  chip.setAttribute('aria-label', chip.title);
  if (card) return chip;
  const kind = /^(add|create)$/.test(f.kind) ? 'add' : f.kind === 'delete' ? 'delete' : 'update';
  chip.append(element('span', 'file-kind ' + kind, kind === 'add' ? 'A' : kind === 'delete' ? 'D' : 'M'),
    element('span', 'file-chip-path', f.path));
  return chip;
}

let exporting: { thread: string; btn: HTMLButtonElement; format: typeof buildThreadReport } | undefined;
function requestSteps() {
  if (demo) render();
  else if (pendingTurn()) refresh();
}
function requestAllSteps() {
  for (const view of views.values()) view.stepsRequested = true;
  requestSteps();
}
function exportThread(btn: HTMLButtonElement, format = buildThreadReport) {
  if (!current || exporting) return;
  exporting = { thread: current.id, btn, format };
  requestAllSteps();
  controls();
}
function finishExport() {
  if (!exporting) return;
  if (!current || exporting.thread !== current.id) { exporting = undefined; return; }
  if (pendingTurn()) return;
  const { btn, format } = exporting;
  exporting = undefined;
  const turns = current.turns.map(r => {
    const v = views.get(r.runId)!;
    return { run: { ...v.detail!, ...r }, events: v.timeline.events };
  });
  void copyText(format(turns), btn);
}
handoffButton.addEventListener('click', () => exportThread(handoffButton, buildHandoffPrompt));
async function attach(run: RunDetail, btn: HTMLButtonElement) {
  if (!app.getHostCapabilities()?.updateModelContext) return;
  try {
    await app.updateModelContext({ content: [{ type: 'text', text: modelContext(run) }] });
    feedback(btn, '已附加');
  } catch { feedback(btn, '附加失败'); }
}

function controls() {
  const timelines = [...views.values()].map(v => v.timeline);
  for (const pill of filters) {
    const key = pill.dataset.filter!;
    setText(pill, pill.dataset.label + ' ' + timelines.reduce((n, t) => n + t.count(key), 0));
    pill.classList.toggle('active', key === filter);
    pill.setAttribute('aria-pressed', String(key === filter));
  }
  expand.disabled = !timelines.some(t => t.hasSteps);
  setText(expand, timelines.some(t => t.hasClosedSteps) || expand.disabled ? '全部展开' : '全部收起');
  $('timeline-hint').hidden = !current || (!query && filter === 'all') || timelines.some(t => t.hasMatch);
  setText($('timeline-hint'), '没有匹配的步骤。');
  finishExport();
  handoffButton.disabled = !!exporting;
  for (const view of views.values()) view.export.disabled = !!exporting;
}

function pendingTurn() {
  if (!current) return;
  const target = primary(current);
  if (!views.get(target.runId)?.detail) return target;
  const pending = (r: RunSummary) => {
    const v = views.get(r.runId);
    // Servers predating threadTurns need a single detail request per missing run.
    return !v?.detail || (v.stepsRequested && (v.hasMore || v.cursor !== r.eventCount || v.detail.status !== r.status));
  };
  return current.activeRuns.find(pending) || current.turns.find(pending);
}

async function loadDetail(runId: string) {
  const result = await appTool('app_get_state', { selected_run_id: runId, detail_only: true, limit: 1 });
  const detail = result.selectedRun as RunDetail | null;
  if (detail?.runId !== runId) throw new Error('找不到该轮对话');
  return detail;
}

function renderContext(thread?: Thread) {
  const bar = $('context-bar');
  bar.hidden = !thread;
  if (!thread) return;
  const { threadId, context, run } = contextTarget(thread);
  const label = $('context-label');
  setText(label, formatContextUsage(context, run.usage));
  const source = context?.source === 'estimate' ? '估算' : context?.source === 'app_server' ? 'Codex app-server' : 'Codex rollout';
  label.title = context ? `剩余 ${compact(context.remainingTokens)} tokens · 来源 ${source} · 已压缩 ${context.compactionCount} 次` : '';
  const handoff = context?.handoffRecommended;
  const status = handoff ? 'handoff' : context?.status || 'unknown';
  bar.dataset.status = status;
  const meter = bar.querySelector<HTMLElement>('[role="progressbar"]')!;
  if (context) meter.setAttribute('aria-valuenow', String(context.usedPercent));
  else meter.removeAttribute('aria-valuenow');
  (meter.firstElementChild as HTMLElement).style.width = (context?.usedPercent || 0) + '%';
  const badge = $('context-badge');
  badge.hidden = !context || status === 'normal';
  badge.dataset.status = handoff ? 'critical' : status;
  setText(badge, handoff ? '建议交接换新' : status === 'critical' ? '即将占满 · 优先压缩' : status === 'warn' ? '建议压缩' : '');
  handoffButton.hidden = badge.hidden;
  remindButton.hidden = badge.hidden || !threadId || !connected || !app.getHostCapabilities()?.updateModelContext;
  const reminder = handoff ? '提醒交接换新' : '提醒 Gemini';
  if (remindButton.dataset.originalLabel) remindButton.dataset.originalLabel = reminder;
  else setText(remindButton, reminder);
  const active = thread.activeRuns.filter(r => threadId && (r.threadId === threadId || r.resumedFromThreadId === threadId));
  const compacting = pendingCompactions.has(threadId) || active.some(r => r.mode === 'compact');
  const reason = !threadId ? '当前会话无持久 threadId，无法压缩' : compacting ? '上下文压缩正在进行中'
    : active.length ? '请等待当前轮次结束或中止后再压缩' : '';
  compactButton.disabled = !!reason;
  compactButton.title = reason || '使用 Codex 原生压缩，继续当前线程';
  setText(compactButton, compacting ? '压缩中…' : '压缩上下文');
  const message = compactError && compactError.threadId === threadId ? compactError.message : '';
  setText($('context-error'), message);
  $('context-error').hidden = !message;
}

remindButton.addEventListener('click', async () => {
  if (!current || remindButton.hidden || remindButton.disabled) return;
  const { threadId, context } = contextTarget(current);
  const reminder = contextRemindText({ threadId, context });
  if (!reminder) return;
  remindButton.disabled = true;
  try {
    await app.updateModelContext({ content: [{ type: 'text', text: reminder }] });
    if (current && contextTarget(current).threadId === threadId) feedback(remindButton, '已提醒');
  } catch {
    if (current && contextTarget(current).threadId === threadId) feedback(remindButton, '提醒失败');
  } finally { remindButton.disabled = false; }
});

compactButton.addEventListener('click', async () => {
  if (!current || compactButton.disabled) return;
  const { run, context, threadId } = contextTarget(current);
  if (!threadId) return;
  pendingCompactions.add(threadId);
  compactError = undefined;
  renderContext(current);
  try {
    let started: RunSummary;
    if (demo) {
      const page = demoCompact({ ...run, context });
      demo.pages.set(page.detail.runId, page);
      started = page.detail;
    } else {
      const response = await app.callServerTool({ name: 'app_compact_thread', arguments: { run_id: run.runId, thread_id: threadId } });
      const result = response.structuredContent;
      if (response.isError || !result?.run) {
        const reason = response.content?.find(part => part.type === 'text');
        throw new Error(reason?.type === 'text' ? reason.text : '无法启动压缩');
      }
      started = result.run as RunSummary;
    }
    if (!runs.some(r => r.runId === started.runId)) runs = [started, ...runs];
    nav.load(runs);
    current = nav.find(selectedId);
    if (current?.turns.some(r => r.runId === started.runId)) selectedId = started.runId;
  } catch (error) {
    compactError = { threadId, message: '压缩失败 · ' + (error instanceof Error ? error.message : String(error)) };
  } finally {
    pendingCompactions.delete(threadId);
    render();
    refresh();
  }
});

function render(page?: Page) {
  const thread = current;
  const target = thread && primary(thread);
  nav.render(thread);
  // A page can be for an earlier turn whose events are still loading.
  // Only the primary turn owns the dispatch preview.
  const selectedPage = page?.selectedRun?.runId === target?.runId ? page : undefined;
  const queue = demo ? [...demo.queue.values()].filter(item => item.runId === target?.runId) : selectedPage?.queuedMessages;
  composer.render(thread, nav.workspaceKey, queue);
  const runId = target?.runId || selectedId;
  const filtered = nav.workspaceKey && (!runId || thread?.workspaceKey === nav.workspaceKey);
  settings.setTarget({ ...(runId && { run_id: runId }), ...(filtered && { workspace_key: nav.workspaceKey }) },
    [target?.conversationId, target?.threadId, target?.cwd], selectedPage?.settingsSummary);
  renderContext(thread);
  setText(title, thread?.title || '等待 Gemini 派发任务');
  title.title = thread ? thread.cwd + ' · ' + thread.title : '';
  $('status-dot').className = 'status-dot ' + (target?.status || 'idle');
  $('empty-state').hidden = !!thread;
  $('timeline-controls').hidden = !thread;
  kill.hidden = target?.status !== 'running';
  kill.classList.remove('hidden');
  kill.disabled = !!(target?.externalReadOnly || target?.source === 'external' || stopping === target?.runId);
  kill.title = target?.source === 'external' ? '外部 CLI 启动的任务，请在对应终端或会话中止' :
    target?.externalReadOnly ? '请在启动任务的 Codex Live 窗口中止' : '中止当前 Codex 进程';
  setText(kill, stopping && stopping === target?.runId ? '中止中…' : '中止');
  setText($('stats-summary'), thread ? thread.turns.length + ' 轮 · ' + thread.workspaceName : '');
  const keep = new Set(thread?.turns.map(r => r.runId));
  const dialogues = new Map(page?.threadTurns?.map(d => [d.runId, d]));
  for (const [id, turn] of views) if (!keep.has(id)) { turn.node.remove(); views.delete(id); }
  thread?.turns.forEach((r, i) => {
    let turn = views.get(r.runId);
    const matches = page?.selectedRun?.runId === r.runId;
    if (turn && matches && page!.resetCursor) { turn.node.remove(); views.delete(r.runId); turn = undefined; }
    if (!turn) {
      turn = new Turn(r, { copy: copyText, file: fileChip, export: exportThread, attach,
        changed: controls, requestSteps, loadDetail });
      views.set(r.runId, turn);
      turn.timeline.setFilter(filter, query);
    }
    if (stream.children[i] !== turn.node) stream.insertBefore(turn.node, stream.children[i] || null);
    const preview = demo?.pages.get(r.runId);
    const dialogue = dialogues.get(r.runId);
    if (r.status === 'running' || query || filter !== 'all' || exporting?.thread === thread.id) {
      turn.stepsRequested = true;
    }
    if (dialogue && (!turn.fullDetail || turn.detail?.eventCount !== r.eventCount || turn.detail?.status !== r.status)) {
      turn.detail = { ...dialogue, ...r, stderr: '' };
      turn.fullDetail = false;
    }
    let events: TimelineEvent[] = [];
    let floor = 0;
    if (preview) {
      turn.detail = preview.detail;
      turn.fullDetail = true;
      if (turn.stepsRequested) {
        events = preview.events.filter(e => e.seq > turn.cursor);
        turn.cursor = preview.detail.eventCount;
        turn.hasMore = false;
      }
    } else if (matches) {
      turn.detail = page!.selectedRun!;
      turn.fullDetail = true;
      if (turn.stepsRequested) {
        turn.cursor = page!.nextSeq;
        turn.hasMore = !!page!.hasMore;
        events = page!.events;
        floor = page!.firstRetainedSeq || 0;
        if (page!.hasMore) floor = Math.min(floor, Math.max(0, turn.cursor - 1999));
      }
    }
    turn.update(r, i, thread.turns.length, target?.runId === r.runId, connected && !!app.getHostCapabilities()?.updateModelContext, events, floor);
  });
  controls();
  tick();
  syncClock();
  if (selectedPage && autoScroll && !frame && target?.status === 'running') {
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (autoScroll) viewport.scrollTop = viewport.scrollHeight;
    });
  }
}

function selectRun(id: string, pin: boolean) {
  pinned = pin;
  selectedId = id;
  current = nav.find(id);
  if (current) nav.reveal(current);
  cancelAnimationFrame(frame);
  frame = 0;
  autoScroll = true;
  $('active-bar').hidden = true;
  render();
  if (demo) {
    const live = current?.active && views.get(current.active.runId);
    viewport.scrollTop = live ? live.node.offsetTop - stream.offsetTop : 0;
  }
  else refresh();
}

function applyPage(page: Page) {
  quota.render(page.quota);
  runs = page.runs;
  nav.load(runs);
  const newest = nav.visible.find(t => t.active);
  current = nav.find(selectedId) || nav.find(page.selectedRun?.runId);
  if (!pinned && newest && newest.id !== lastLive) current = newest;
  if (current) nav.reveal(current);
  lastLive = newest?.id;
  selectedId = current ? primary(current).runId : null;
  hostSupportsAuxPane = !!page.hostSupportsAuxPane;
  render(page);
  // A collapsed historical turn can have thousands of unseen events.
  page.hasMore = !!pendingTurn();
  setText($('conn-state'), newest ? '实时同步中' : '已连接 · 待机');
}

const poll = new PollLoop({
  active: () => runs.some(r => r.status === 'running'),
  read: async (wait: number, signal: AbortSignal) => {
    const pending = pendingTurn();
    const id = pending?.runId || selectedId;
    const view = id && views.get(id);
    const detailOnly = !view?.stepsRequested;
    const res = await app.callServerTool({ name: 'app_get_state', arguments: {
      selected_run_id: id || undefined, workspace_key: nav.workspaceKey || undefined, limit: 200,
      after_seq: (detailOnly ? view?.detail?.eventCount : view?.cursor) || 0,
      ...(detailOnly && { detail_only: true }),
      wait_ms: pending ? 0 : wait, known_run_count: runs.length, known_status: view?.detail?.status,
    } }, { signal });
    if (res.isError || !res.structuredContent) throw new Error('无法获取对话');
    return res.structuredContent;
  },
  apply: applyPage,
  onError: (err: Error) => setText($('conn-state'), '同步重试中 (' + err.message + ')'),
});
function refresh() { if (connected) void poll.start(); }

function tick() {
  const now = Date.now();
  nav.tick(now);
  const r = current && primary(current);
  setText($('run-timer'), clockDuration(r?.status === 'running' ? now - r.startedAt : r?.durationMs || 0));
  if (current) for (const run of current.activeRuns) {
    const activity = views.get(run.runId)?.timeline.tick(now);
    if (activity && run.runId === r?.runId) setText($('active-step'), activity);
  }
  $('active-step').hidden = r?.status !== 'running';
}
function syncClock() {
  const needed = !document.hidden && nav.threads.some(t => t.active);
  if (needed === (timer !== undefined)) return;
  clearInterval(timer);
  timer = needed ? window.setInterval(tick, 1000) : undefined;
}
document.addEventListener('visibilitychange', () => {
  poll.setVisible(document.visibilityState !== 'hidden');
  syncClock();
});
window.addEventListener('pagehide', () => { poll.stop(); clearInterval(timer); timer = undefined; });
window.addEventListener('pageshow', e => { if (e.persisted) { refresh(); syncClock(); } });

kill.addEventListener('click', async () => {
  const r = current && primary(current);
  if (!r || r.status !== 'running' || r.externalReadOnly || r.source === 'external' || stopping === r.runId) return;
  stopping = r.runId;
  poll.stop();
  const generation = poll.generation;
  render();
  try {
    if (demo) {
      const page = demo.pages.get(r.runId)!;
      page.detail.status = 'killed';
      page.detail.canSteer = false;
      page.detail.finishedAt = Date.now();
      page.detail.durationMs = page.detail.finishedAt - page.detail.startedAt;
      page.events.push({ seq: ++page.detail.eventCount, ts: page.detail.finishedAt, kind: 'run_finished', data: { status: 'killed' } });
      nav.load(runs);
      current = nav.find(selectedId);
    } else {
      const res = await app.callServerTool({ name: 'app_kill_run', arguments: { run_id: r.runId } });
      if (res.isError) throw new Error('中止失败');
    }
  } catch { if (selectedId === r.runId) feedback(kill, '中止失败'); }
  finally {
    stopping = null;
    render();
    // A visibility change can invalidate this generation while the stop RPC is
    // pending. Re-arm a stopped loop so revealing the pane always resyncs.
    if (!poll.enabled || generation === poll.generation) refresh();
  }
});

async function clearFinished() {
  if (demo) {
    runs = runs.filter(r => r.status === 'running');
    nav.load(runs);
    current = nav.find(selectedId) || nav.threads[0];
    selectedId = current ? primary(current).runId : null;
    render();
  } else if (connected) {
    try {
      const res = await app.callServerTool({ name: 'app_clear_finished', arguments: {} });
      if (res.isError) throw new Error();
      refresh();
    } catch { setText($('conn-state'), '清除失败'); }
  }
}
$('btn-clear-sidebar').addEventListener('click', clearFinished);
$('btn-clear-compact').addEventListener('click', clearFinished);
function refilter() {
  query = search.value.trim().toLowerCase();
  for (const turn of views.values()) turn.timeline.setFilter(filter, query);
  if (query || filter !== 'all') requestAllSteps();
  controls();
}
for (const pill of filters) pill.addEventListener('click', () => { filter = pill.dataset.filter!; refilter(); });
expand.addEventListener('click', () => {
  const open = [...views.values()].some(v => v.timeline.hasClosedSteps);
  for (const turn of views.values()) turn.timeline.expandAll(open);
  if (open) requestAllSteps();
  controls();
});
function showSearch(open: boolean) {
  search.hidden = !open;
  $('btn-search').setAttribute('aria-expanded', String(open));
  if (open) search.focus();
  else { search.value = ''; refilter(); $('btn-search').focus(); }
}
$('btn-search').addEventListener('click', () => showSearch(search.hidden));
search.addEventListener('input', refilter);
document.addEventListener('keydown', e => {
  if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey || !current) return;
  if (e.key === 'Escape' && !search.hidden) { e.preventDefault(); showSearch(false); return; }
  if ((e.target as Element).closest('input, textarea, select, [contenteditable=true]')) return;
  if (e.key === '/') { e.preventDefault(); showSearch(true); }
  if (e.key === 'j' || e.key === 'k') {
    const index = nav.visible.findIndex(t => t.id === current!.id) + (e.key === 'j' ? 1 : -1);
    const next = nav.visible[index];
    if (next) { e.preventDefault(); selectRun(primary(next).runId, true); }
  }
});
viewport.addEventListener('scroll', () => {
  autoScroll = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 36;
  $('active-bar').hidden = autoScroll || !current?.active;
});
$('btn-jump-live').addEventListener('click', () => {
  autoScroll = true;
  $('active-bar').hidden = true;
  viewport.scrollTop = viewport.scrollHeight;
});

function loadDemoMode() {
  demo = demoHistory();
  quota.render(demo.quota);
  document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme') === 'dark' ? 'dark' : 'light';
  setText($('conn-state'), '本地预览');
  runs = Array.from(demo.pages.values(), p => p.detail);
  nav.load(runs);
  selectRun('run-live-1', false);
}
async function bootstrap() {
  // Standalone browser preview mode for visual QA
  if (window.self === window.top && new URLSearchParams(window.location.search).has('demo')) {
    loadDemoMode();
    return;
  }

  // Register MCP Apps handlers BEFORE app.connect()
  app.ontoolinput = ({ arguments: args }: any) => {
    if (args && typeof args === 'object' && (args.prompt || args.mode === 'review')) {
      title.textContent = args.conversation_title || args.title || '正在向 Codex 派发任务…';
      $('status-dot').className = 'status-dot running';
    }
  };

  app.ontoolresult = (result: any) => {
    const sc = result?.structuredContent;
    if (!sc) return;
    const id = sc.activeRunId || sc.selectedRun?.runId;
    if (id && (sc.action === 'started' || !selectedId)) selectRun(id, false);
    else refresh();
  };

  app.onhostcontextchanged = (ctx: any) => {
    if (ctx?.theme) {
      applyDocumentTheme(ctx.theme);
      document.documentElement.setAttribute('data-theme', ctx.theme);
    }
    if (ctx?.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
  };

  try {
    await app.connect();
    poll.setVisible(document.visibilityState !== 'hidden');
    connected = true;
    const ctx = app.getHostContext();
    if (ctx?.theme) {
      applyDocumentTheme(ctx.theme);
      document.documentElement.setAttribute('data-theme', ctx.theme);
    }
    if (ctx?.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
    $('conn-state').textContent = '已连接';
    refresh();
  } catch (err: any) {
    $('conn-state').textContent = `宿主未连接 (${err?.message || 'standalone'})`;
  }
}

void bootstrap();


