import { Timeline, button, element, setText, type TimelineEvent } from './timeline';
import { promptPreview } from './threads.js';
import { formatUsage, speedLabel } from './ui-utils.js';

export type FileChange = { path: string; kind: string };
export interface ContextTelemetry {
  usedTokens: number; windowTokens: number; usedPercent: number; remainingTokens: number;
  status: 'normal' | 'warn' | 'critical'; source: string; compactionCount: number; handoffRecommended?: boolean;
  lastCompactedAt: number | null; updatedAt: number; beforeCompactTokens?: number; afterCompactTokens?: number;
}
export interface RunSummary {
  runId: string; title: string; cwd: string; model: string; reasoningEffort: string; mode: string; sandbox: string;
  serviceTier?: string | null;
  trigger?: 'gemini' | 'user' | 'manual';
  canSteer?: boolean;
  steeredMessages?: { text: string; ts: number }[];
  ephemeral?: boolean;
  context?: ContextTelemetry | null;
  source?: string; externalReadOnly?: boolean; conversationId?: string; conversationTitle?: string;
  status: string; activityPreview?: string; startedAt: number; finishedAt: number | null; durationMs: number;
  threadId: string | null; resumedFromThreadId?: string | null; exitCode: number | null;
  eventCount: number; commandCount: number; filesChanged: FileChange[]; usage: Record<string, number> | null;
  configSource?: { modelSource?: string; effortSource?: string; serviceTierSource?: string; requestedModel?: string;
    requestedEffort?: string; requestedServiceTier?: string; capabilityClampedFrom?: string; serviceTierClampedFrom?: string };
}
export interface RunDetail extends RunSummary { prompt: string; finalOutput: string; stderr: string; error: string | null; }
type Actions = {
  copy: (text: string, target: HTMLElement) => void;
  file: (file: FileChange, cwd: string) => HTMLElement;
  attach: (run: RunDetail, btn: HTMLButtonElement) => void;
  export: (btn: HTMLButtonElement) => void;
  changed: () => void;
};

export class Turn {
  readonly node = element('section', 'dialogue-turn');
  readonly timeline: Timeline;
  detail?: RunDetail;
  cursor = 0;
  hasMore = true;
  private summary: RunSummary;
  private bubble = element('div', 'prompt-bubble');
  private sender = element('strong', 'sender');
  private number = element('span', 'turn-number');
  private time = element('time', 'turn-time');
  private model = element('span', 'model-chip');
  private speed = element('span', 'speed-badge');
  private policy = element('span', 'policy-badge');
  private compactBadge = element('span', 'compact-mode-badge', 'compact');
  private prompt = element('div', 'prompt-body');
  private more: HTMLButtonElement;
  private copy: HTMLButtonElement;
  private resume: HTMLButtonElement;
  private attach: HTMLButtonElement;
  readonly export: HTMLButtonElement;
  private usage = element('span', 'turn-usage');
  private promptExpanded = false;
  private renderedPrompt?: string;
  constructor(run: RunSummary, actions: Actions) {
    this.summary = run;
    this.node.dataset.runId = run.runId;
    const header = element('header', 'prompt-header');
    this.copy = button('复制指令', 'micro-btn copy-prompt', () => actions.copy(this.detail?.prompt || '', this.copy));
    this.more = button('', 'prompt-toggle', () => {
      this.promptExpanded = !this.promptExpanded;
      this.showPrompt();
    });
    this.time.dateTime = new Date(run.startedAt).toISOString();
    this.time.textContent = new Date(run.startedAt).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
    this.time.title = new Date(run.startedAt).toLocaleString();
    const modelLine = element('div', 'model-line');
    modelLine.append(this.model, ' · ', this.speed, this.policy, this.compactBadge);
    header.append(this.sender, this.number, this.time, modelLine, this.copy);
    this.bubble.append(header, this.prompt, this.more);
    this.timeline = new Timeline(run, { ...actions, file: file => actions.file(file, this.summary.cwd) });
    const response = element('div', 'gpt-response');
    response.append(element('strong', 'sender response-sender', 'GPT · Codex'), this.timeline.rail, this.timeline.replies);
    const footer = element('footer', 'turn-footer');
    this.resume = button('复制 resume', 'micro-btn resume-turn', () => {
      if (this.summary.threadId && !this.summary.ephemeral) actions.copy('codex resume ' + this.summary.threadId, this.resume);
    });
    this.export = button('导出 Markdown', 'micro-btn export-thread', () => actions.export(this.export));
    this.export.title = '复制整个对话的 Markdown';
    this.attach = button('附加到对话', 'micro-btn attach-turn', () => {
      if (this.detail) actions.attach({ ...this.detail, ...this.summary }, this.attach);
    });
    footer.append(this.usage, this.resume, this.export, this.attach);
    this.node.append(this.bubble, response, footer);
  }

  private showPrompt() {
    const preview = promptPreview(this.detail?.prompt || '', this.promptExpanded);
    setText(this.prompt, this.detail ? preview.text || '未记录提示词' : '正在读取提示词…');
    this.more.hidden = preview.lineCount <= 8;
    this.more.setAttribute('aria-expanded', String(this.promptExpanded));
    setText(this.more, this.promptExpanded ? '收起提示词' : '展开完整提示词 (共 ' + preview.lineCount + ' 行)');
  }

  update(run: RunSummary, index: number, total: number, primary: boolean, canAttach: boolean, events: TimelineEvent[] = [], floor = 0) {
    this.summary = run;
    const external = run.source === 'external';
    const user = run.trigger === 'user' && run.mode !== 'compact';
    this.sender.classList.toggle('sender-user', user);
    setText(this.sender, run.mode === 'compact' ? '上下文压缩' : user ? '用户 → GPT' : external ? '外部 CLI → GPT' : 'Gemini → GPT');
    this.compactBadge.hidden = run.mode !== 'compact';
    this.number.hidden = total <= 1;
    setText(this.number, '第 ' + (index + 1) + ' 轮');
    setText(this.model, (run.model || '模型未记录') + ' · ' + (run.reasoningEffort || '强度未记录'));
    this.model.title = run.mode + ' · ' + run.sandbox;
    setText(this.speed, speedLabel(run.serviceTier));
    this.speed.dataset.speed = run.serviceTier || '';
    this.speed.title = run.serviceTier ? '速度 · ' + run.serviceTier : '未记录本轮速度';
    const source = run.configSource;
    const origins = [source?.effortSource, source?.modelSource, source?.serviceTierSource];
    const policy = origins.includes('plugin_cap') ? '上限约束' : origins.includes('plugin_enforce') ? '强制锁定' : '';
    this.policy.hidden = !policy && !source?.capabilityClampedFrom && !source?.serviceTierClampedFrom;
    setText(this.policy, policy || '模型支持范围');
    this.policy.title = [source?.requestedModel && '请求模型 ' + source.requestedModel,
      source?.requestedEffort && '请求强度 ' + source.requestedEffort,
      source?.requestedServiceTier && '请求速度 ' + source.requestedServiceTier,
      source?.capabilityClampedFrom && '模型已从 ' + source.capabilityClampedFrom + ' 调低强度',
      source?.serviceTierClampedFrom && '模型已从 ' + speedLabel(source.serviceTierClampedFrom) + ' 调低速度'].filter(Boolean).join(' · ');
    if (this.renderedPrompt !== this.detail?.prompt || !this.detail) {
      this.renderedPrompt = this.detail?.prompt;
      this.showPrompt();
    }
    this.copy.disabled = !this.detail?.prompt;
    this.resume.hidden = !run.threadId || !!run.ephemeral;
    this.resume.title = 'codex resume ' + (run.threadId || '');
    for (const [btn, id] of [[this.resume, 'btn-resume'], [this.attach, 'btn-attach'], [this.export, 'btn-export']] as const) {
      if (primary) btn.id = id; else btn.removeAttribute('id');
    }
    this.attach.hidden = !canAttach;
    this.attach.disabled = !this.detail;
    setText(this.usage, [formatUsage(run.usage), run.context && '上下文 ' + run.context.usedPercent + '%'].filter(Boolean).join(' · '));
    this.timeline.update(this.detail ? { ...this.detail, ...run } : run, index === total - 1, events, floor);
  }
}
