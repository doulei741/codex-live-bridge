import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { looseObject, boolean, optional } from 'zod/mini';
import { button, clockDuration, element, setText, type TimelineEvent } from './timeline';
import { setupSettings, demoSettings, type SettingsSummary, type SettingsPayload } from './settings';
import { PollLoop } from './poll-loop.js';
import { buildThreadReport, fileUri, modelContext } from './ui-utils.js';
import { Navigation, primary, type Thread } from './navigation';
import { Turn, type RunSummary, type RunDetail, type FileChange } from './turn';
import { demoHistory } from './demo';

const ToggleAuxPaneResultSchema = looseObject({ isError: optional(boolean()) });
type Page = {
  settingsSummary?: SettingsSummary; runs: RunSummary[]; selectedRun: RunDetail | null; events: TimelineEvent[];
  nextSeq: number; hasMore?: boolean; firstRetainedSeq?: number; hostSupportsAuxPane?: boolean; resetCursor?: boolean;
};
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const title = $('run-title');
const viewport = $('stream-viewport');
const stream = $('timeline');
const kill = $<HTMLButtonElement>('btn-kill');
const search = $<HTMLInputElement>('search-input');
const expand = $<HTMLButtonElement>('btn-expand-all');
const filters = Array.from(document.querySelectorAll<HTMLButtonElement>('.filter-pill'));
const app = new App({ name: 'Codex Bridge', version: '2.0.0' }, {});
const nav = new Navigation(id => selectRun(id, true));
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
const readDemoSettings = demoSettings();
const updateSettings = setupSettings(async patch => {
  if (demo) return readDemoSettings(patch);
  const res = await app.callServerTool({ name: patch ? 'app_update_settings' : 'app_get_settings', arguments: patch || {} });
  if (res.isError || !res.structuredContent) throw new Error('宿主未返回设置');
  return res.structuredContent as SettingsPayload;
});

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


function fileChip(f: FileChange, cwd: string) {
  const supported = connected && (hostSupportsAuxPane || !!app.getHostCapabilities()?.experimental?.['com.google.antigravity/toggle-aux-pane']);
  const chip = button('', 'file-chip', async () => {
    if (supported) {
      try {
        const result = await app.request({
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri: fileUri(cwd, f.path) },
        }, ToggleAuxPaneResultSchema);
        if (!result.isError) return;
      } catch { /* A host can withdraw the extension or reject a file URI. */ }
    }
    await copyText(f.path);
  });
  chip.title = (supported ? '打开文件 ' : '复制文件路径 ') + f.path;
  chip.setAttribute('aria-label', chip.title);
  const kind = /^(add|create)$/.test(f.kind) ? 'add' : f.kind === 'delete' ? 'delete' : 'update';
  chip.append(element('span', 'file-kind ' + kind, kind === 'add' ? 'A' : kind === 'delete' ? 'D' : 'M'),
    element('span', 'file-chip-path', f.path));
  return chip;
}

function exportThread(btn: HTMLButtonElement) {
  if (!current || pendingTurn()) return;
  const turns = current.turns.map(r => {
    const v = views.get(r.runId)!;
    return { run: { ...v.detail!, ...r }, events: v.timeline.events };
  });
  void copyText(buildThreadReport(turns), btn);
}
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
  expand.disabled = !timelines.some(t => t.count('activity'));
  setText(expand, timelines.some(t => t.hasClosedSteps) || expand.disabled ? '全部展开' : '全部收起');
  $('timeline-hint').hidden = !current || (!query && filter === 'all') || timelines.some(t => t.hasMatch);
  setText($('timeline-hint'), '没有匹配的步骤。');
  const loading = !!pendingTurn();
  for (const view of views.values()) view.export.disabled = loading;
}

function pendingTurn() {
  return current?.turns.find(r => {
    const v = views.get(r.runId);
    return !v?.detail || v.hasMore || v.cursor !== r.eventCount || v.detail.status !== r.status;
  });
}

function render(page?: Page) {
  const thread = current;
  const target = thread && primary(thread);
  nav.render(thread);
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
  for (const [id, turn] of views) if (!keep.has(id)) { turn.node.remove(); views.delete(id); }
  thread?.turns.forEach((r, i) => {
    let turn = views.get(r.runId);
    const matches = page?.selectedRun?.runId === r.runId;
    if (turn && matches && page!.resetCursor) { turn.node.remove(); views.delete(r.runId); turn = undefined; }
    if (!turn) {
      turn = new Turn(r, { copy: copyText, file: fileChip, export: exportThread, attach, changed: controls });
      views.set(r.runId, turn);
      turn.timeline.setFilter(filter, query);
    }
    if (stream.children[i] !== turn.node) stream.insertBefore(turn.node, stream.children[i] || null);
    const preview = demo?.get(r.runId);
    let events: TimelineEvent[] = [];
    let floor = 0;
    if (preview) {
      turn.detail = preview.detail;
      events = preview.events.filter(e => e.seq > turn.cursor);
      turn.cursor = preview.detail.eventCount;
      turn.hasMore = false;
    } else if (matches) {
      turn.detail = page!.selectedRun!;
      turn.cursor = page!.nextSeq;
      turn.hasMore = !!page!.hasMore;
      events = page!.events;
      floor = page!.firstRetainedSeq || 0;
      if (page!.hasMore) floor = Math.min(floor, Math.max(0, turn.cursor - 1999));
    }
    turn.update(r, i, thread.turns.length, target?.runId === r.runId, connected && !!app.getHostCapabilities()?.updateModelContext, events, floor);
  });
  controls();
  tick();
  syncClock();
  if (page?.events.length && autoScroll && !frame && target?.status === 'running') {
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
  if (demo) viewport.scrollTop = 0;
  else refresh();
}

function applyPage(page: Page) {
  runs = page.runs;
  nav.load(runs);
  const newest = nav.threads.find(t => t.active);
  current = nav.find(selectedId) || nav.find(page.selectedRun?.runId);
  if (!pinned && newest && newest.id !== lastLive) current = newest;
  lastLive = newest?.id;
  selectedId = current ? primary(current).runId : null;
  updateSettings(page.settingsSummary);
  hostSupportsAuxPane = !!page.hostSupportsAuxPane;
  render(page);
  // PollLoop drains unfinished historical pages immediately. Only the primary
  // turn gets a held read; other live turns reconcile from the fresh summaries.
  page.hasMore = !!pendingTurn();
  setText($('conn-state'), newest ? '实时同步中' : '已连接 · 待机');
}

const poll = new PollLoop({
  active: () => runs.some(r => r.status === 'running'),
  read: async (wait: number, signal: AbortSignal) => {
    const pending = pendingTurn();
    const id = pending?.runId || selectedId;
    const view = id && views.get(id);
    const res = await app.callServerTool({ name: 'app_get_state', arguments: {
      selected_run_id: id || undefined, after_seq: view?.cursor || 0, limit: 200,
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
      const page = demo.get(r.runId)!;
      page.detail.status = 'killed';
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
  controls();
}
for (const pill of filters) pill.addEventListener('click', () => { filter = pill.dataset.filter!; refilter(); });
expand.addEventListener('click', () => {
  const open = [...views.values()].some(v => v.timeline.hasClosedSteps);
  for (const turn of views.values()) turn.timeline.expandAll(open);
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
  document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme') === 'dark' ? 'dark' : 'light';
  setText($('conn-state'), '本地预览');
  runs = Array.from(demo.values(), p => p.detail);
  nav.load(runs);
  const initial = readDemoSettings();
  updateSettings({ ...initial.settings, effectiveModel: initial.effectivePreview.model, effectiveEffort: initial.effectivePreview.reasoningEffort,
    effectiveServiceTier: initial.effectivePreview.serviceTier });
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
    updateSettings(sc.settingsSummary);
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


