import { element, setText } from './timeline';

type WindowQuota = {
  remainingPercent: number;
  usedPercent: number;
  windowMinutes: number | null;
  resetsAt: number | null;
};
export type Quota = {
  planType: string | null;
  primary: WindowQuota | null;
  secondary: WindowQuota | null;
  credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
  updatedAt: number;
  limitId?: string | null;
  limitName?: string | null;
  reachedType?: string | null;
  source?: string;
};

let clock: Intl.DateTimeFormat | undefined;
function localTime(time: number) {
  clock ??= new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  return Number.isFinite(new Date(time).getTime()) ? clock.format(time) : '--';
}
function countdown(ms: number) {
  if (ms <= 0) return '已到重置时间，请刷新';
  const minutes = Math.ceil(ms / 60000);
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return '剩余 ' + Math.floor(hours / 24) + '天 ' + hours % 24 + '小时';
  return '剩余 ' + (hours ? hours + '小时 ' : '') + minutes % 60 + '分钟';
}
function label(minutes: number | null, primary: boolean) {
  if (!minutes) return primary ? '主要窗口' : '次要窗口';
  if (minutes === 10080) return '7 天周额度';
  if (minutes % 1440 === 0) return minutes / 1440 + ' 天窗口';
  if (minutes % 60 === 0) return minutes / 60 + ' 小时窗口';
  return minutes + ' 分钟窗口';
}
function tone(percent: number) {
  return percent <= 10 ? 'var(--error)' : percent <= 25 ? 'var(--warn)' : 'var(--good)';
}
function percent(value: number) { return Math.round(value * 10) / 10 + '%'; }

export function setupQuota(refresh: () => Promise<Quota | null>) {
  const trigger = document.querySelector<HTMLButtonElement>('#quota-trigger')!;
  const panel = document.getElementById('quota-panel')!;
  const ring = document.getElementById('quota-ring')!;
  const summary = document.getElementById('sidebar-quota')!;
  const plan = document.getElementById('quota-plan')!;
  const windows = document.getElementById('quota-windows')!;
  const credits = document.getElementById('quota-credits')!;
  const updated = document.getElementById('quota-updated')!;
  const status = document.getElementById('quota-status')!;
  const button = document.querySelector<HTMLButtonElement>('#quota-refresh')!;
  let data: Quota | null = null;
  let previous = 'null';
  let timer: number | undefined;

  function showWindow(item: WindowQuota, primary: boolean) {
    const title = label(item.windowMinutes, primary);
    const value = item.remainingPercent;
    const header = element('div', 'quota-line', title);
    header.append(element('strong', '', percent(value)));
    const bar = element('div', 'quota-bar');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', title + '剩余额度');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-valuenow', String(value));
    const fill = element('span');
    fill.style.width = value + '%';
    fill.style.background = tone(value);
    bar.append(fill);
    const row = element('section', 'quota-window');
    row.append(header, bar);
    const reset = item.resetsAt && item.resetsAt * (item.resetsAt < 1e12 ? 1000 : 1);
    if (reset && Number.isFinite(new Date(reset).getTime())) {
      row.append(element('p', 'quota-reset', countdown(reset - Date.now()) + ' · 重置于 ' + localTime(reset)));
    }
    windows.append(row);
  }

  // Only a visible popover needs the local countdown. No timer ever requests account data.
  function details() {
    clearTimeout(timer);
    if (panel.hidden || document.hidden) return;
    windows.replaceChildren();
    if (data?.primary) showWindow(data.primary, true);
    if (data?.secondary) showWindow(data.secondary, false);
    if (!windows.childElementCount) setText(windows, '暂无窗口数据，可手动刷新。');
    const balance = data?.credits;
    credits.hidden = !balance;
    if (balance) setText(credits, '积分 · ' + (balance.unlimited ? '无限' : balance.balance ?? (balance.hasCredits ? '可用' : '无可用积分')));
    setText(updated, data ? '更新于 ' + localTime(data.updatedAt) : '尚未同步');
    if (data?.primary?.resetsAt || data?.secondary?.resetsAt) timer = window.setTimeout(details, 60000);
  }

  function render(next?: Quota | null) {
    if (next === undefined || (next && data && next.updatedAt < data.updatedAt)) return;
    const key = JSON.stringify(next);
    if (key === previous) return;
    previous = key;
    data = next;
    const value = (data?.primary || data?.secondary)?.remainingPercent;
    const name = data?.planType?.replace(/^pro[_ -]?max$/i, 'Pro Max')
      .replace(/[_-]+/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase()) || 'Codex';
    const text = '额度 ' + (value == null ? '--' : percent(value));
    setText(trigger.querySelector('span')!, text);
    setText(summary, name + ' · ' + text);
    setText(plan, name);
    ring.style.color = tone(value ?? 100);
    ring.setAttribute('stroke-dasharray', (value ?? 0) + ' 100');
    setText(status, '');
    details();
  }

  function toggle(open: boolean) {
    panel.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
    setText(status, '');
    details();
  }
  trigger.addEventListener('click', () => toggle(panel.hidden));
  function dismissOutside(e: Event) {
    if (!panel.hidden && !trigger.contains(e.target as Node) && !panel.contains(e.target as Node)) toggle(false);
  }
  document.addEventListener('click', dismissOutside);
  document.addEventListener('focusin', dismissOutside);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !panel.hidden) {
      e.stopImmediatePropagation();
      toggle(false);
      trigger.focus();
    }
  });
  document.addEventListener('visibilitychange', details);
  button.addEventListener('click', async () => {
    button.disabled = true;
    setText(button, '刷新中…');
    setText(status, '');
    try {
      const snapshot = await refresh();
      if (!snapshot) throw new Error('暂未获取额度');
      render(snapshot);
      setText(status, '已刷新');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setText(status, /unknown tool/i.test(message) ? '请重连 Codex Live Bridge 后再刷新额度' : message);
    } finally {
      button.disabled = false;
      setText(button, '刷新额度');
    }
  });
  return { render };
}
