import { button, setText } from './timeline';
import { formatRunConfig, speedLabel } from './ui-utils.js';

type Policy = 'enforce' | 'cap' | 'default';
type Tier = 'default' | 'priority' | 'ultrafast';
type Speed = 'auto' | Tier;
type Choices = { model: string; reasoningEffort: string; serviceTier: Speed; policyMode: Policy; updatedAt: number | null };
export type SettingsSummary = Choices & { effectiveModel: string; effectiveEffort: string; effectiveServiceTier: Tier };
type Model = { slug: string; displayName: string; efforts: string[]; serviceTiers: Tier[];
  serviceTierMeta?: Partial<Record<Tier, { name?: string; description?: string }>> };
export type SettingsPayload = {
  settings: Choices;
  availableModels: Model[];
  localConfig: { model?: string; reasoningEffort?: string; serviceTier?: Tier };
  effectivePreview: { model: string; reasoningEffort: string; serviceTier: Tier; policyMode: Policy; error?: string };
};
export type SettingsPatch = { model?: string; reasoning_effort?: string; service_tier?: Speed; policy_mode?: Policy };

const effortLevels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const tiers: Tier[] = ['default', 'priority', 'ultrafast'];
const speeds: Speed[] = ['auto', ...tiers];
const speedHints = { auto: '由调用参数或本机配置决定', default: '默认速度', priority: '加快响应，用量更多', ultrafast: '极速响应' };
const policies = {
  enforce: ['强制锁定', '覆盖 Gemini 传参'],
  cap: ['上限约束', '强度和速度不超过所选上限'],
  default: ['仅作默认', '允许 Gemini 指定'],
};

export function setupSettings(request: (patch?: SettingsPatch) => Promise<SettingsPayload>) {
  const trigger = document.querySelector<HTMLButtonElement>('#settings-trigger')!;
  const triggerModel = trigger.querySelector<HTMLElement>('.trigger-model')!;
  const triggerOptions = trigger.querySelector<HTMLElement>('.trigger-options')!;
  const panel = document.querySelector<HTMLElement>('#settings-panel')!;
  const model = panel.querySelector<HTMLSelectElement>('#settings-model')!;
  const reset = panel.querySelector<HTMLButtonElement>('#settings-reset')!;
  const status = panel.querySelector<HTMLElement>('#settings-status')!;
  const preview = panel.querySelector<HTMLElement>('#settings-preview')!;
  let busy = false;
  let details: SettingsPayload | undefined;
  let summary: SettingsSummary | undefined;
  const efforts = ['auto', ...effortLevels].map(value => {
    const btn = button(value === 'auto' ? '自动' : value, 'segment', () => load({ reasoning_effort: value }));
    btn.dataset.effort = value;
    return btn;
  });
  const tierButtons = speeds.map(value => {
    const btn = button(speedLabel(value), 'segment', () => load({ service_tier: value }));
    btn.dataset.tier = value;
    return btn;
  });
  const policyButtons = (Object.keys(policies) as Policy[]).map(value => {
    const [name, hint] = policies[value];
    const btn = button(name, 'segment', () => load({ policy_mode: value }));
    btn.dataset.policy = value;
    btn.title = hint;
    btn.setAttribute('aria-label', name + '（' + hint + '）');
    return btn;
  });
  panel.querySelector('#settings-efforts')!.append(...efforts);
  panel.querySelector('#settings-tiers')!.append(...tierButtons);
  panel.querySelector('#settings-policies')!.append(...policyButtons);

  function showSummary(next: SettingsSummary) {
    summary = next;
    setText(triggerModel, next.effectiveModel);
    setText(triggerOptions, ' · ' + next.effectiveEffort + ' · ' + speedLabel(next.effectiveServiceTier));
    trigger.title = '派发设置：' + trigger.textContent + '（' + policies[next.policyMode][0] + '）';
    trigger.setAttribute('aria-label', trigger.title);
  }
  function render() {
    model.disabled = reset.disabled = busy || !details;
    const local = details?.localConfig.model || 'gpt-6.2-sol';
    const choices = details?.settings;
    const effectiveModel = choices?.model === 'auto' ? local : choices?.model;
    const catalog = details?.availableModels.find(m => m.slug === effectiveModel);
    const supported = catalog?.efforts;
    for (const btn of efforts) {
      const value = btn.dataset.effort!;
      btn.disabled = busy || !details || (value !== 'auto' && !!supported?.length && !supported.includes(value));
      btn.setAttribute('aria-pressed', String(value === choices?.reasoningEffort));
    }
    for (const btn of tierButtons) {
      const tier = btn.dataset.tier as Speed;
      const unsupported = tier !== 'auto' && !!catalog && !catalog.serviceTiers.includes(tier);
      const meta = tier === 'auto' ? undefined : catalog?.serviceTierMeta?.[tier];
      btn.title = [speedHints[tier], meta?.description || meta?.name, unsupported && '此模型不支持'].filter(Boolean).join(' · ');
      btn.disabled = busy || !details || unsupported;
      btn.setAttribute('aria-pressed', String(tier === choices?.serviceTier));
    }
    for (const btn of policyButtons) {
      btn.disabled = busy || !details;
      btn.setAttribute('aria-pressed', String(btn.dataset.policy === choices?.policyMode));
    }
    if (!details || !choices) return;
    const options = [new Option('自动（本机：' + local + '）', 'auto'),
      ...details.availableModels.map(m => new Option(m.displayName || m.slug, m.slug))];
    if (!options.some(o => o.value === choices.model)) options.push(new Option(choices.model, choices.model));
    model.replaceChildren(...options);
    model.value = choices.model;
    const conf = details.effectivePreview;
    const [name, hint] = policies[choices.policyMode];
    setText(preview, conf.error || '下次 Gemini 调用生效：' + formatRunConfig(conf) + '（' + name + '，' + hint + '）');
  }
  async function load(patch?: SettingsPatch) {
    if (busy) return;
    busy = true;
    render();
    setText(status, patch ? '保存中…' : '正在读取设置…');
    try {
      details = await request(patch);
      const stale = (details.settings.updatedAt || 0) < (summary?.updatedAt || 0);
      if (!stale) showSummary({ ...details.settings, effectiveModel: details.effectivePreview.model,
        effectiveEffort: details.effectivePreview.reasoningEffort, effectiveServiceTier: details.effectivePreview.serviceTier });
      setText(status, patch ? '已保存，下次派发立即生效' : '');
      if (stale && !panel.hidden) queueMicrotask(() => load());
    } catch (error) {
      setText(status, (patch ? '保存失败：' : '读取失败：') + (error instanceof Error ? error.message : String(error)));
    } finally {
      busy = false;
      render();
    }
  }
  trigger.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    trigger.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) void load();
  });
  model.addEventListener('change', () => load({ model: model.value }));
  reset.addEventListener('click', () => load({ model: 'auto', reasoning_effort: 'auto', service_tier: 'auto', policy_mode: 'enforce' }));
  return (next?: SettingsSummary) => {
    if (!next || (next.updatedAt || 0) < (summary?.updatedAt || 0)) return;
    const changed = summary?.updatedAt !== next.updatedAt || summary?.effectiveModel !== next.effectiveModel ||
      summary?.effectiveEffort !== next.effectiveEffort || summary?.effectiveServiceTier !== next.effectiveServiceTier;
    showSummary(next);
    if (changed && !panel.hidden && !busy) void load();
  };
}

// Preview data is local to the standalone page and uses the live control path.
export function demoSettings() {
  const local = { model: 'gpt-6.2-sol', reasoningEffort: 'medium', serviceTier: 'priority' as Tier };
  const fast = { name: 'Fast', description: '2x speed, increased usage' };
  const serviceTierMeta = { priority: fast, ultrafast: { name: 'Ultrafast', description: 'The fastest available responses for latency-sensitive work.' } };
  const models: Model[] = [
    { slug: 'gpt-6.2-astra', displayName: 'gpt-6.2-astra', efforts: effortLevels, serviceTiers: tiers, serviceTierMeta },
    { slug: local.model, displayName: local.model, efforts: effortLevels.slice(0, -1), serviceTiers: tiers, serviceTierMeta },
    { slug: 'gpt-6.1-terra', displayName: 'gpt-6.1-terra', efforts: effortLevels.slice(0, -2),
      serviceTiers: ['default', 'priority'], serviceTierMeta: { priority: fast } },
  ];
  const settings: Choices = { model: 'auto', reasoningEffort: 'auto', serviceTier: 'auto', policyMode: 'enforce', updatedAt: null };
  return (patch?: SettingsPatch): SettingsPayload => {
    if (patch) {
      settings.model = patch.model ?? settings.model;
      settings.reasoningEffort = patch.reasoning_effort ?? settings.reasoningEffort;
      settings.serviceTier = patch.service_tier ?? settings.serviceTier;
      settings.policyMode = patch.policy_mode ?? settings.policyMode;
      settings.updatedAt = Date.now();
    }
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
    return { settings: { ...settings }, localConfig: local, availableModels: models,
      effectivePreview: { model, reasoningEffort: effort, serviceTier, policyMode: settings.policyMode } };
  };
}
