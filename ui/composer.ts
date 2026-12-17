import { button, element, setText } from './timeline';
import { primary, type Thread } from './navigation';
import type { RunSummary } from './turn';

export type QueuedMessage = { id: string; prompt: string };
export type SendArgs = { run_id?: string; workspace_key?: string; prompt: string; delivery: 'auto' | 'steer' | 'queue' };
export type SendResult = { action: 'steered' | 'queued' | 'started'; queuedItem?: QueuedMessage; run?: RunSummary };

export function setupComposer(actions: {
  send: (args: SendArgs) => Promise<SendResult>;
  cancel: (id: string) => Promise<boolean>;
  refresh: (started?: RunSummary) => void;
}) {
  const form = document.querySelector<HTMLFormElement>('#composer-form')!;
  const input = form.querySelector('textarea')!;
  const placeholder = input.placeholder;
  const hint = document.getElementById('composer-hint')!;
  const status = document.getElementById('composer-status')!;
  const group = document.getElementById('composer-delivery')!;
  const send = document.querySelector<HTMLButtonElement>('#btn-send')!;
  const sendLabel = send.querySelector('span')!;
  const strip = document.getElementById('composer-queue')!;
  const pills = group.querySelectorAll<HTMLButtonElement>('[data-delivery]');
  const drafts = new Map<string, string>();
  let key = '';
  let workspace = '';
  let run: RunSummary | undefined;
  let model = '';
  let queue: QueuedMessage[] = [];
  let queueIdle = false;
  let delivery: SendArgs['delivery'] = 'auto';
  let preferQueue = false;
  let busy = false;

  function resize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 120) + 'px';
  }

  function update() {
    const live = run?.status === 'running';
    const blocked = live && (run.externalReadOnly || run.source === 'external');
    input.disabled = !!blocked;
    input.placeholder = blocked ? run.source === 'external' ? '外部 CLI 执行中…' : '其他窗口执行中…' : placeholder;
    group.hidden = !live || blocked || !run.canSteer;
    delivery = !live || blocked ? 'auto' : group.hidden || preferQueue ? 'queue' : 'steer';
    for (const pill of pills) pill.setAttribute('aria-pressed', String(pill.dataset.delivery === delivery));
    hint.classList.toggle('live', live);
    setText(hint, live ? blocked ? '外部执行中' : group.hidden ? '当前轮次结束后自动发送' : '运行中'
      : run && !run.ephemeral ? '续接当前会话 · ' + (model || run.model)
      : '新建对话 · ' + ((run?.cwd || workspace).split(/[\\/]/).filter(Boolean).at(-1) || '当前工作区'));
    const label = busy ? '发送中…' : delivery === 'steer' ? '实时发送' : delivery === 'queue' ? '加入队列' : '发送';
    if (send.title !== label) {
      setText(sendLabel, label);
      send.title = label;
    }
    send.disabled = busy || input.disabled || !input.value.trim();
  }

  function showError(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    setText(status, /unknown tool/i.test(message) ? '后台插件尚未重连，重连 Codex Live Bridge 后即可使用底部输入栏' : message);
  }

  function showQueue(items: QueuedMessage[]) {
    const idle = run?.status !== 'running';
    if (idle === queueIdle && items.length === queue.length && items.every((item, i) => queue[i].id === item.id)) return;
    queueIdle = idle;
    queue = items;
    strip.hidden = !items.length;
    strip.replaceChildren(...items.map(item => {
      const row = element('div', 'queue-item');
      const preview = element('span', 'queue-prompt', item.prompt);
      preview.title = item.prompt;
      const cancel = button('取消', 'micro-btn', () => remove(false));
      const edit = button('取回', 'micro-btn', () => remove(true));
      edit.title = '移回输入栏，编辑后手动发送';
      async function remove(restore: boolean) {
        const target = key;
        edit.disabled = cancel.disabled = true;
        try {
          if (await actions.cancel(item.id) && restore) {
            const append = (draft = '') => draft ? draft + '\n' + item.prompt : item.prompt;
            if (target === key) {
              input.value = append(input.value);
              resize();
              update();
              input.focus();
            } else drafts.set(target, append(drafts.get(target)));
          }
          showQueue(queue.filter(q => q.id !== item.id));
          actions.refresh();
        } catch (error) {
          if (row.isConnected) showError(error);
          edit.disabled = cancel.disabled = false;
        }
      }
      row.append(element('span', 'turn-count', '排队中'), preview);
      if (idle) row.append(edit);
      row.append(cancel);
      return row;
    }));
  }

  function render(thread: Thread | undefined, workspaceKey: string, queued?: QueuedMessage[]) {
    const next = thread && primary(thread);
    const id = thread?.id || 'workspace:' + workspaceKey;
    if (id !== key) {
      if (input.value) drafts.set(key, input.value);
      key = id;
      input.value = drafts.get(id) || '';
      drafts.delete(id);
      resize();
      setText(status, '');
    }
    if (next?.runId !== run?.runId) {
      preferQueue = false;
      model = '';
      showQueue([]);
    }
    run = next;
    workspace = workspaceKey;
    if (queued) showQueue(queued);
    update();
  }

  for (const pill of pills) pill.addEventListener('click', () => {
    preferQueue = pill.dataset.delivery === 'queue';
    setText(status, '');
    update();
  });
  input.addEventListener('input', () => {
    resize();
    setText(status, '');
    send.disabled = busy || !input.value.trim();
  });
  window.addEventListener('resize', resize);
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    if (!send.disabled) form.requestSubmit();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (send.disabled) return;
    const text = input.value;
    const target = key;
    busy = true;
    setText(status, '');
    update();
    try {
      const result = await actions.send({ prompt: text.trim(), delivery, run_id: run?.runId, workspace_key: workspace || undefined });
      if (target === key) {
        if (input.value === text) {
          input.value = '';
          resize();
        }
        if (result.queuedItem && !queue.some(q => q.id === result.queuedItem!.id)) showQueue([...queue, result.queuedItem]);
      } else if (drafts.get(target) === text) drafts.delete(target);
      actions.refresh(target === key && result.action === 'started' ? result.run : undefined);
    } catch (error) {
      if (target === key) showError(error);
    } finally {
      busy = false;
      update();
    }
  });
  return { render, setModel(value: string) { model = value; update(); } };
}
