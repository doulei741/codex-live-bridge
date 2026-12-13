import { button, setText } from './timeline';
import { formatRunConfig, speedLabel } from './ui-utils.js';
import { settingsSummary, settingsTarget, settingsView } from '../src/settings-view.js';
import { applyScopeUpdate, resolveScopes } from '../src/settings-scopes.js';
import type { RunSummary } from './turn';

type Policy = 'enforce' | 'cap' | 'default';
type Tier = 'default' | 'priority' | 'ultrafast';
type Speed = 'auto' | Tier;
type Scope = 'global' | 'workspace' | 'conversation';
type Choices = { model: string; reasoningEffort: string; serviceTier: Speed; policyMode: Policy; updatedAt: number | null };
type Preview = { model: string; reasoningEffort: string; serviceTier: Tier; policyMode: Policy; error?: string };
type Inherited = { [K in Exclude<keyof Choices, 'updatedAt'>]: { value: Choices[K]; from: Scope } };
type Overrides = { activeScope: Scope; hasConversationOverride: boolean; hasWorkspaceOverride: boolean;
  overrideKeys: { workspaces: string[]; conversations: string[] } };
export type SettingsSummary = Choices & Partial<Overrides> & { effectiveModel: string; effectiveEffort: string; effectiveServiceTier: Tier;
  targetWorkspaceKey?: string; targetConversationKey?: string | null };
type Model = { slug: string; displayName: string; efforts: string[]; serviceTiers: Tier[];
  serviceTierMeta?: Partial<Record<Tier, { name?: string; description?: string }>> };
export type SettingsPayload = Overrides & {
  legacyServer?: boolean;
  scope: Scope;
  target: { workspaceKey: string; workspaceName: string; cwd: string; conversationKey: string | null;
    conversationLabel: string; canTargetWorkspace: boolean; canTargetConversation: boolean };
  settings: Choices;
  scopeSettings: { [K in keyof Choices]: Choices[K] | 'inherit' };
  inherited: Inherited | null;
  availableModels: Model[];
  localConfig: { model?: string; reasoningEffort?: string; serviceTier?: Tier };
  effectivePreview: Preview;
  scopePreview: Preview;
};
export type SettingsResult = SettingsPayload | {
  settings: Choices; effectivePreview: Preview; availableModels?: Model[]; localConfig?: SettingsPayload['localConfig'];
  target?: never;
};
type Target = { run_id?: string; workspace_key?: string };
type SettingsPatch = { model?: string; reasoning_effort?: string; service_tier?: Speed | 'inherit';
  policy_mode?: Policy | 'inherit'; reset?: boolean };
type Request = (args: Target & { scope?: Scope }, patch?: SettingsPatch) => Promise<SettingsResult>;

// A running server can serve a newer ui.html from disk before it reconnects.
function normalizeSettings(result: SettingsResult): SettingsPayload {
  if (result?.target && result.scopeSettings) return result;
  return {
    legacyServer: true, scope: 'global', activeScope: 'global',
    target: { workspaceKey: '', workspaceName: '', cwd: '', conversationKey: null, conversationLabel: '',
      canTargetWorkspace: false, canTargetConversation: false },
    settings: result.settings, scopeSettings: result.settings, inherited: null,
    hasWorkspaceOverride: false, hasConversationOverride: false, overrideKeys: { workspaces: [], conversations: [] },
    effectivePreview: result.effectivePreview, scopePreview: result.effectivePreview,
    availableModels: result.availableModels || [], localConfig: result.localConfig || {},
  };
}

function legacyPatch({ model, reasoning_effort, service_tier, policy_mode }: SettingsPatch): SettingsPatch {
  return Object.fromEntries(Object.entries({ model, reasoning_effort, service_tier, policy_mode })
    .filter(([, value]) => value !== undefined));
}

const effortLevels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const tiers: Tier[] = ['default', 'priority', 'ultrafast'];
const speedHints = { auto: '由调用参数或本机配置决定', default: '默认速度', priority: '加快响应，用量更多', ultrafast: '极速响应' };
const policies = {
  enforce: ['强制锁定', '覆盖 Gemini 传参'],
  cap: ['上限约束', '强度和速度不超过所选上限'],
  default: ['仅作默认', '允许 Gemini 指定'],
};
const names = { global: '全局', workspace: '工作区', conversation: '对话' };
const previewNames = { global: '全局默认', workspace: '此工作区', conversation: '此对话' };

export function setupSettings(request: Request, onSummary: (keys: Overrides['overrideKeys'], model: string) => void) {
  const trigger = document.querySelector<HTMLButtonElement>('#settings-trigger')!;
  const badge = trigger.querySelector<HTMLElement>('.trigger-scope')!;
  const triggerModel = trigger.querySelector<HTMLElement>('.trigger-model')!;
  const triggerOptions = trigger.querySelector<HTMLElement>('.trigger-options')!;
  const panel = document.querySelector<HTMLElement>('#settings-panel')!;
  const model = panel.querySelector<HTMLSelectElement>('#settings-model')!;
  const reset = panel.querySelector<HTMLButtonElement>('#settings-reset')!;
  const status = panel.querySelector<HTMLElement>('#settings-status')!;
  const preview = panel.querySelector<HTMLElement>('#settings-preview')!;
  const scopeHint = panel.querySelector<HTMLElement>('#settings-scope-hint')!;
  const tabs = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-scope]'));
  let target: Target = {};
  let identity = '';
  let generation = 0;
  let busy = false;
  let details: SettingsPayload | undefined;
  let summary: SettingsSummary | undefined;
  let version = 0;
  const efforts = ['inherit', 'auto', ...effortLevels].map(value => {
    const label = value === 'inherit' ? '继承' : value === 'auto' ? '自动' : value;
    const btn = button(label, 'segment', () => save({ reasoning_effort: value }));
    btn.dataset.effort = value;
    return btn;
  });
  const tierButtons = (['inherit', 'auto', ...tiers] as const).map(value => {
    const btn = button(value === 'inherit' ? '继承' : speedLabel(value), 'segment', () => save({ service_tier: value }));
    btn.dataset.tier = value;
    return btn;
  });
  const policyButtons = (['inherit', ...Object.keys(policies)] as (Policy | 'inherit')[]).map(value => {
    const [label, hint] = value === 'inherit' ? ['继承', ''] : policies[value];
    const btn = button(label, 'segment', () => save({ policy_mode: value }));
    btn.dataset.policy = value;
    btn.title = hint;
    if (hint) btn.setAttribute('aria-label', label + '（' + hint + '）');
    return btn;
  });
  panel.querySelector('#settings-efforts')!.append(...efforts);
  panel.querySelector('#settings-tiers')!.append(...tierButtons);
  panel.querySelector('#settings-policies')!.append(...policyButtons);
  for (const tab of tabs) tab.addEventListener('click', () => load(tab.dataset.scope as Scope));

  function showSummary(next: SettingsSummary) {
    summary = next;
    version = next.updatedAt || 0;
    const activeScope = next.activeScope || 'global';
    setText(badge, names[activeScope]);
    badge.dataset.scope = activeScope;
    setText(triggerModel, next.effectiveModel);
    setText(triggerOptions, ' · ' + next.effectiveEffort + ' · ' + speedLabel(next.effectiveServiceTier));
    trigger.title = '派发设置：' + badge.textContent + ' · ' + triggerModel.textContent + triggerOptions.textContent
      + '（' + policies[next.policyMode][0] + '）';
    trigger.setAttribute('aria-label', trigger.title);
    onSummary(next.overrideKeys || { workspaces: [], conversations: [] }, next.effectiveModel);
  }

  function render() {
    model.disabled = busy || !details;
    for (const tab of tabs) {
      const scope = tab.dataset.scope as Scope;
      const reason = details?.legacyServer && scope !== 'global' ? '后台插件服务尚未重启，重连 Codex Live Bridge 后可启用按对话/工作区独立配置'
        : scope === 'workspace' && !details?.target.canTargetWorkspace ? '请先选择工作区'
        : scope === 'conversation' && !details?.target.canTargetConversation ? '请选择有对话 ID 或线程 ID 的对话' : '';
      tab.disabled = busy || !details || !!reason;
      tab.title = reason;
      tab.setAttribute('aria-pressed', String(scope === details?.scope));
      tab.classList.toggle('custom', !!(scope === 'workspace' ? details?.hasWorkspaceOverride
        : scope === 'conversation' && details?.hasConversationOverride));
    }
    reset.disabled = busy || !details || (details.scope === 'workspace' && !details.hasWorkspaceOverride)
      || (details.scope === 'conversation' && !details.hasConversationOverride);
    const choices = details?.scopeSettings;
    const conf = details?.scopePreview;
    const parent = details?.inherited;
    const catalog = details?.availableModels.find(m => m.slug === conf?.model);
    const supported = catalog?.efforts;
    for (const btn of efforts) {
      const value = btn.dataset.effort!;
      const inherit = value === 'inherit';
      btn.hidden = inherit && !parent;
      if (inherit && parent) btn.title = '继承' + names[parent.reasoningEffort.from] + '：'
        + (parent.reasoningEffort.value === 'auto' ? '自动' : parent.reasoningEffort.value);
      btn.disabled = busy || !details || (!inherit && value !== 'auto' && !!supported?.length && !supported.includes(value));
      btn.setAttribute('aria-pressed', String(value === choices?.reasoningEffort));
    }
    for (const btn of tierButtons) {
      const tier = btn.dataset.tier as Speed | 'inherit';
      btn.hidden = tier === 'inherit' && !parent;
      btn.disabled = busy || !details;
      if (tier === 'inherit') {
        if (parent) btn.title = '继承' + names[parent.serviceTier.from] + '：' + speedLabel(parent.serviceTier.value);
      } else {
        const unsupported = tier !== 'auto' && !!catalog && !catalog.serviceTiers.includes(tier);
        const meta = tier === 'auto' ? undefined : catalog?.serviceTierMeta?.[tier];
        btn.title = [speedHints[tier], meta?.description || meta?.name, unsupported && '此模型不支持'].filter(Boolean).join(' · ');
        btn.disabled ||= unsupported;
      }
      btn.setAttribute('aria-pressed', String(tier === choices?.serviceTier));
    }
    for (const btn of policyButtons) {
      btn.disabled = busy || !details;
      const inherit = btn.dataset.policy === 'inherit';
      btn.hidden = inherit && !parent;
      if (inherit && parent) btn.title = '继承' + names[parent.policyMode.from] + '：' + policies[parent.policyMode.value][0];
      btn.setAttribute('aria-pressed', String(btn.dataset.policy === choices?.policyMode));
    }
    if (!details || !choices || !conf) return;
    const { scope, target } = details;
    const description = details.legacyServer ? '全局默认（后台服务尚未重连，重连 Codex Live Bridge 插件后即可按对话/工作区独立配置）'
      : scope === 'conversation' ? '对话「' + target.conversationLabel + '」 · 未设项继承工作区或全局'
      : scope === 'workspace' ? '工作区「' + target.workspaceName + '」 · 未设置项继承自全局' : '全局默认 · 适用于所有继承这些设置的工作区和对话';
    setText(scopeHint, '当前编辑：' + description);
    setText(reset, parent ? '恢复继承' : '恢复自动');
    const local = details.localConfig.model || 'gpt-6.2-sol';
    const options = [new Option('自动（本机：' + local + '）', 'auto'),
      ...details.availableModels.map(m => new Option(m.displayName || m.slug, m.slug))];
    if (parent) {
      const inherited = parent.model.value;
      const label = options.find(o => o.value === inherited)?.text || inherited;
      const option = new Option('继承上级（' + label + '）', 'inherit');
      option.title = '继承' + names[parent.model.from] + '：' + label;
      options.unshift(option);
    }
    if (!options.some(o => o.value === choices.model)) options.push(new Option(choices.model, choices.model));
    model.replaceChildren(...options);
    model.value = choices.model;
    const [name, hint] = policies[conf.policyMode];
    setText(preview, previewNames[scope] + '下次调用生效：' + (conf.error || formatRunConfig(conf) + '（' + name + '）'));
    preview.title = hint;
  }

  function defaultScope() {
    // Without an override the server chooses the most specific bindable scope.
    return summary?.hasConversationOverride ? 'conversation' : summary?.hasWorkspaceOverride ? 'workspace' : undefined;
  }
  function save(patch: SettingsPatch) {
    if (!busy && details) void load(details.scope, patch);
  }
  async function load(scope?: Scope, patch?: SettingsPatch) {
    const token = ++generation;
    const requestedVersion = version;
    busy = true;
    render();
    setText(status, patch ? '保存中…' : '正在读取设置…');
    try {
      const response = patch && details?.legacyServer
        ? await request({}, legacyPatch(patch))
        : await request(scope ? { ...target, scope } : target, patch);
      if (token !== generation) return;
      const result = normalizeSettings(response);
      // Retry only when a newer poll overtook this request. A restored file
      // can legitimately have an older timestamp on a fresh read.
      if (requestedVersion < version && (result.settings.updatedAt || 0) < version) return load(scope);
      showSummary(settingsSummary(result));
      if (!scope && result.scope === 'conversation' && result.activeScope === 'workspace' && !panel.hidden) {
        return load('workspace');
      }
      details = result;
      setText(status, patch ? '已保存，下次派发立即生效' : '');
    } catch (error) {
      if (token === generation) setText(status, (patch ? '保存失败：' : '读取失败：') + (error instanceof Error ? error.message : String(error)));
    } finally {
      if (token === generation) {
        busy = false;
        render();
      }
    }
  }
  trigger.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    trigger.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) void load(defaultScope());
  });
  model.addEventListener('change', () => save({ model: model.value }));
  reset.addEventListener('click', () => save(details?.scope === 'global'
    ? { model: 'auto', reasoning_effort: 'auto', service_tier: 'auto', policy_mode: 'enforce' } : { reset: true }));

  function setTarget(nextTarget: Target, binding: (string | null | undefined)[], next?: SettingsSummary) {
    const key = JSON.stringify([nextTarget, binding]);
    const changedTarget = key !== identity;
    if (changedTarget) {
      generation++;
      identity = key;
      target = nextTarget;
      busy = false;
      summary = details = undefined;
    }
    if (next && (next.updatedAt || 0) < version) next = undefined;
    const changed = next && (summary?.updatedAt !== next.updatedAt || summary?.effectiveModel !== next.effectiveModel ||
      summary?.effectiveEffort !== next.effectiveEffort || summary?.effectiveServiceTier !== next.effectiveServiceTier ||
      (summary?.targetConversationKey ?? null) !== (next.targetConversationKey ?? null));
    if (next) showSummary(next);
    if (changedTarget && (!next || !panel.hidden)) void load(defaultScope());
    else if (changed && !panel.hidden && !busy) void load(details?.scope);
  }
  return { setTarget };
}

// Preview data is local to the standalone page and uses the live control path.
export function demoSettings(seed: { workspaceKey: string; conversationKey: string }) {
  const local = { model: 'gpt-6.2-sol', reasoningEffort: 'medium', serviceTier: 'priority' as Tier };
  const fast = { name: 'Fast', description: '2x speed, increased usage' };
  const serviceTierMeta = { priority: fast, ultrafast: { name: 'Ultrafast', description: 'The fastest available responses for latency-sensitive work.' } };
  const models: Model[] = [
    { slug: 'gpt-6.3-astra', displayName: 'gpt-6.3-astra', efforts: effortLevels, serviceTiers: tiers, serviceTierMeta },
    { slug: 'gpt-6.2-astra', displayName: 'gpt-6.2-astra', efforts: effortLevels, serviceTiers: tiers, serviceTierMeta },
    { slug: local.model, displayName: local.model, efforts: effortLevels.slice(0, -1), serviceTiers: tiers, serviceTierMeta },
    { slug: 'gpt-6.1-terra', displayName: 'gpt-6.1-terra', efforts: effortLevels.slice(0, -2),
      serviceTiers: ['default', 'priority'], serviceTierMeta: { priority: fast } },
  ];
  const updatedAt = Date.now();
  let all = {
    global: { model: 'gpt-6.3-astra', reasoningEffort: 'ultra', serviceTier: 'default', policyMode: 'enforce', updatedAt },
    workspaces: { [seed.workspaceKey]: { serviceTier: 'priority', updatedAt } },
    conversations: { [seed.conversationKey]: { model: local.model, reasoningEffort: 'high', updatedAt } },
    updatedAt,
  };
  function preview(settings: Choices) {
    const model = settings.model === 'auto' ? local.model : settings.model;
    const catalog = models.find(m => m.slug === model)!;
    const supported = catalog.efforts;
    let effort = settings.reasoningEffort === 'auto' ? local.reasoningEffort : settings.reasoningEffort;
    if (settings.policyMode === 'cap' && effortLevels.indexOf(effort) > effortLevels.indexOf(local.reasoningEffort)) {
      effort = local.reasoningEffort;
    }
    effort = supported.filter(e => effortLevels.indexOf(e) <= effortLevels.indexOf(effort)).at(-1) || supported[0];
    let tier = settings.serviceTier === 'auto' ? local.serviceTier : settings.serviceTier;
    if (settings.policyMode === 'cap' && tiers.indexOf(tier) > tiers.indexOf(local.serviceTier)) tier = local.serviceTier;
    const serviceTier = catalog.serviceTiers.filter(t => tiers.indexOf(t) <= tiers.indexOf(tier)).at(-1)!;
    return { model, reasoningEffort: effort, serviceTier, policyMode: settings.policyMode };
  }
  return (args: Target & { scope?: Scope }, run?: RunSummary, patch?: SettingsPatch): SettingsPayload => {
    const target = settingsTarget(args, run);
    const scope = args.scope ?? (target.conversationKey ? 'conversation' : target.workspaceKey ? 'workspace' : 'global');
    if (patch) {
      const fields = { model: patch.model, reasoningEffort: patch.reasoning_effort,
        serviceTier: patch.service_tier, policyMode: patch.policy_mode };
      all = applyScopeUpdate(all, { scope, key: scope === 'conversation' ? target.conversationKey : target.workspaceKey,
        aliasThreadKey: target.aliasThreadKey, reset: patch.reset,
        patch: Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) });
    }
    return { ...settingsView(resolveScopes(all, target), target, scope, preview), localConfig: local, availableModels: models };
  };
}
