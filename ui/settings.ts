import { button, setText } from './timeline';

type Policy = 'enforce' | 'cap' | 'default';
type Choices = { model: string; reasoningEffort: string; policyMode: Policy; updatedAt: number | null };
export type SettingsSummary = Choices & { effectiveModel: string; effectiveEffort: string };
export type SettingsPayload = {
  settings: Choices;
  availableModels: { slug: string; displayName: string; efforts: string[] }[];
  localConfig: { model?: string; reasoningEffort?: string };
  effectivePreview: { model: string; reasoningEffort: string; policyMode: Policy; error?: string };
};
export type SettingsPatch = { model?: string; reasoning_effort?: string; policy_mode?: Policy };

const effortLevels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const policies = {
  enforce: ['强制锁定', '覆盖 Gemini 传参'],
  cap: ['上限约束', '不高于所选强度'],
  default: ['仅作默认', '允许 Gemini 指定'],
};

export function setupSettings(request: (patch?: SettingsPatch) => Promise<SettingsPayload>) {
  const trigger = document.querySelector<HTMLButtonElement>('#settings-trigger')!;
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
  const policyButtons = (Object.keys(policies) as Policy[]).map(value => {
    const [name, hint] = policies[value];
    const btn = button(name, 'segment', () => load({ policy_mode: value }));
    btn.dataset.policy = value;
    btn.title = hint;
    btn.setAttribute('aria-label', name + '（' + hint + '）');
    return btn;
  });
  panel.querySelector('#settings-efforts')!.append(...efforts);
  panel.querySelector('#settings-policies')!.append(...policyButtons);

  function showSummary(next: SettingsSummary) {
    summary = next;
    const configured = next.model !== 'auto' || next.reasoningEffort !== 'auto';
    const marker = next.policyMode === 'cap' ? '上限 · ' : next.policyMode === 'enforce' && configured ? '🔒 ' : '';
    const label = marker + '模型 · ' + next.effectiveModel + ' / ' + next.effectiveEffort;
    setText(trigger, label);
    trigger.title = label + '（' + policies[next.policyMode][0] + '）';
  }
  function render() {
    model.disabled = reset.disabled = busy || !details;
    const local = details?.localConfig.model || 'gpt-6.2-sol';
    const choices = details?.settings;
    const effectiveModel = choices?.model === 'auto' ? local : choices?.model;
    const supported = details?.availableModels.find(m => m.slug === effectiveModel)?.efforts;
    for (const btn of efforts) {
      const value = btn.dataset.effort!;
      btn.disabled = busy || !details || (value !== 'auto' && !!supported?.length && !supported.includes(value));
      btn.setAttribute('aria-pressed', String(value === choices?.reasoningEffort));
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
    setText(preview, conf.error || '下次 Gemini 调用生效：' + conf.model + ' · ' + conf.reasoningEffort + '（' + name + '，' + hint + '）');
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
        effectiveEffort: details.effectivePreview.reasoningEffort });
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
  reset.addEventListener('click', () => load({ model: 'auto', reasoning_effort: 'auto', policy_mode: 'enforce' }));
  return (next?: SettingsSummary) => {
    if (!next || (next.updatedAt || 0) < (summary?.updatedAt || 0)) return;
    const changed = summary?.updatedAt !== next.updatedAt || summary?.effectiveModel !== next.effectiveModel ||
      summary?.effectiveEffort !== next.effectiveEffort;
    showSummary(next);
    if (changed && !panel.hidden && !busy) void load();
  };
}

// Preview data is local to the standalone page and uses the live control path.
export function demoSettings() {
  const local = { model: 'gpt-6.2-sol', reasoningEffort: 'medium' };
  const models = [
    { slug: 'gpt-6.2-astra', displayName: 'gpt-6.2-astra', efforts: effortLevels },
    { slug: 'gpt-6.2-sol', displayName: 'gpt-6.2-sol', efforts: effortLevels.slice(0, -1) },
  ];
  const settings: Choices = { model: 'auto', reasoningEffort: 'auto', policyMode: 'enforce', updatedAt: null };
  return (patch?: SettingsPatch): SettingsPayload => {
    if (patch) {
      settings.model = patch.model ?? settings.model;
      settings.reasoningEffort = patch.reasoning_effort ?? settings.reasoningEffort;
      settings.policyMode = patch.policy_mode ?? settings.policyMode;
      settings.updatedAt = Date.now();
    }
    const model = settings.model === 'auto' ? local.model : settings.model;
    const supported = models.find(m => m.slug === model)?.efforts || effortLevels;
    let effort = settings.reasoningEffort === 'auto' ? local.reasoningEffort : settings.reasoningEffort;
    if (settings.policyMode === 'cap' && effortLevels.indexOf(effort) > effortLevels.indexOf(local.reasoningEffort)) {
      effort = local.reasoningEffort;
    }
    effort = supported.filter(e => effortLevels.indexOf(e) <= effortLevels.indexOf(effort)).at(-1) || supported[0];
    return { settings: { ...settings }, localConfig: local, availableModels: models,
      effectivePreview: { model, reasoningEffort: effort, policyMode: settings.policyMode } };
  };
}
