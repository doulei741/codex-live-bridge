'use strict';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { computeContextTelemetry } = require('../src/usage');
const { launchBrowser, openMonitor } = require('./browser/host.cjs');

let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

async function verifyWidth(page, width) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  const overflow = await page.evaluate(() => Array.from(document.querySelectorAll('body *')).filter(el => {
    const r = el.getBoundingClientRect();
    return r.width && (r.left < -1 || r.right > innerWidth + 1);
  }).map(el => el.id || el.className));
  assert.deepEqual(overflow, [], 'Horizontal overflow at ' + width + 'px');
}

for (const theme of ['light', 'dark']) {
  test(`scoped dispatch follows selection, inheritance and reset at every width in ${theme} mode`, async t => {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    t.after(() => page.close());
    const demo = pathToFileURL(path.join(__dirname, '../dist/ui.html'));
    demo.search = 'demo=1&theme=' + theme;
    const trigger = page.locator('#settings-trigger');
    const panel = page.locator('#settings-panel');
    const tab = scope => panel.locator(`[data-scope="${scope}"]`);
    const reset = panel.locator('#settings-reset');
    const model = panel.locator('#settings-model');
    const workspace = page.locator('.workspace-filter:visible');
    const speed = tier => panel.locator(`[data-tier="${tier}"]`);
    const preview = panel.locator('#settings-preview');
    async function checkTrigger(scope, config) {
      const badge = trigger.locator('.trigger-scope');
      assert.equal(await badge.getAttribute('data-scope'), scope);
      assert.equal(await badge.textContent(), { global: '全局', workspace: '工作区', conversation: '对话' }[scope]);
      assert.ok((await trigger.textContent()).endsWith(config), await trigger.textContent());
    }
    for (const width of [360, 520, 780, 1024]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(demo.href);
      await trigger.filter({ hasText: 'gpt-6.3-astra' }).waitFor();
      await checkTrigger('global', 'gpt-6.3-astra · ultra · 标准');
      if (width >= 780) {
        const dot = '[title="已设置独立派发配置"]';
        assert.equal(await page.locator('.workspace-name').filter({ hasText: 'roadshow-ppt' }).locator(dot).count(), 1);
        assert.equal(await page.locator('.sidebar-item').filter({ hasText: '检查轨迹回放' }).locator(dot).count(), 1);
      }
      await trigger.click();
      assert.deepEqual(await panel.locator('#settings-scopes button').allTextContents(), ['当前对话', '当前工作区', '全局默认']);
      assert.equal(await tab('conversation').getAttribute('aria-pressed'), 'true');
      assert.ok(await reset.isDisabled());
      assert.equal(await model.inputValue(), 'inherit');
      assert.match(await model.locator('option').first().innerText(), /继承上级.*gpt-6.3-astra/);
      assert.equal(await panel.locator('[data-effort=inherit]').getAttribute('title'), '继承全局：ultra');
      await verifyWidth(page, width);

      await workspace.selectOption('/work/roadshow-ppt');
      await checkTrigger('workspace', 'gpt-6.3-astra · ultra · 快速');
      assert.equal(await tab('workspace').getAttribute('aria-pressed'), 'true');
      assert.match(await panel.locator('#settings-scope-hint').innerText(), /roadshow-ppt/);
      assert.match(await preview.innerText(), /^此工作区下次调用生效/);
      await model.selectOption('gpt-6.1-terra');
      await tab('conversation').click();
      assert.equal(await model.inputValue(), 'inherit');
      assert.ok(await speed('ultrafast').isDisabled());
      assert.ok(await panel.locator('[data-effort=ultra]').isDisabled());
      assert.equal(await speed('inherit').getAttribute('title'), '继承工作区：快速');
      await verifyWidth(page, width);

      await workspace.selectOption('/work/robot-sim');
      await checkTrigger('conversation', 'gpt-6.2-sol · high · 标准');
      assert.equal(await tab('conversation').getAttribute('aria-pressed'), 'true');
      assert.match(await panel.locator('#settings-scope-hint').innerText(), /检查轨迹回放/);
      assert.equal(await panel.getByRole('button', { name: '继承', exact: true }).count(), 3);
      await speed('priority').click();
      await checkTrigger('conversation', 'gpt-6.2-sol · high · 快速');
      await tab('global').click();
      assert.match(await preview.innerText(), /^全局默认下次调用生效：gpt-6.3-astra · ultra · 标准/);
      assert.equal(await model.locator('option[value=inherit]').count(), 0);
      assert.equal(await panel.locator('button:visible').filter({ hasText: '继承' }).count(), 0);
      assert.equal(await reset.innerText(), '恢复自动');
      await verifyWidth(page, width);
      await tab('workspace').click();
      assert.ok(await reset.isDisabled());
      assert.equal(await speed('inherit').getAttribute('aria-pressed'), 'true');
      await page.locator('.active-run').filter({ hasText: 'codex-bridge' }).click();
      await checkTrigger('global', 'gpt-6.3-astra · ultra · 标准');
      await workspace.selectOption('/work/robot-sim');
      await checkTrigger('conversation', 'gpt-6.2-sol · high · 快速');
      await speed('inherit').click();
      assert.match(await preview.innerText(), /^此对话下次调用生效：gpt-6.2-sol · high · 标准/);
      assert.equal(await reset.innerText(), '恢复继承');
      await reset.click();
      await checkTrigger('global', 'gpt-6.3-astra · ultra · 标准');
      assert.equal(await model.inputValue(), 'inherit');
      assert.ok(await reset.isDisabled());
      assert.ok(await panel.isVisible());
      await verifyWidth(page, width);
    }
  });

  test(`context indicators and one-click demo compaction fit each width in ${theme} mode`, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async text => { window.copied = text; } },
    }));
    const demo = pathToFileURL(path.join(__dirname, '../dist/ui.html'));
    demo.search = 'demo=1&theme=' + theme;
    for (const width of [360, 520, 780, 1024]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(demo.href);
      const bar = page.locator('#context-bar');
      const meter = bar.getByRole('progressbar');
      const button = bar.locator('#btn-compact');
      const handoff = bar.locator('#btn-handoff');
      const badge = bar.locator('#context-badge');
      const label = bar.locator('#context-label');
      await bar.waitFor();
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      assert.equal(await label.innerText(), '上下文 42.7% · 110.4k / 258.4k · 缓存 96%');
      assert.ok(await handoff.isHidden());
      assert.equal(await meter.getAttribute('aria-valuenow'), '42.7');
      assert.equal(await meter.getAttribute('aria-valuemin'), '0');
      assert.equal(await meter.getAttribute('aria-valuemax'), '100');
      assert.ok(await badge.isHidden() && await button.isDisabled());
      assert.match(await button.getAttribute('title'), /等待当前轮次/);
      assert.equal(await page.locator('.active-run .context-pill:visible').count(), 1);
      await page.locator('.active-run').filter({ hasText: 'roadshow-ppt' }).click();
      assert.equal(await badge.innerText(), '建议压缩');
      assert.ok(await handoff.isVisible());
      assert.equal(await meter.getAttribute('aria-valuenow'), '74');
      assert.ok(await button.isDisabled());
      await verifyWidth(page, width);

      if (width < 780) await page.locator('#run-select').selectOption('sim-followup');
      else {
        const row = page.locator('.sidebar-item').filter({ hasText: '检查轨迹回放' });
        assert.equal(await row.locator('.context-pill').innerText(), '88.6%');
        await row.click();
      }
      assert.equal(await badge.innerText(), '即将占满 · 优先压缩');
      assert.ok(await handoff.isEnabled());
      assert.equal(await meter.getAttribute('aria-valuenow'), '88.6');
      assert.ok(await button.isEnabled() && await bar.locator('#btn-remind-compact').isHidden());
      assert.match(await label.getAttribute('title'), /剩余 29\.4k tokens.*Codex rollout.*0 次/);
      assert.equal(await page.locator('.dialogue-turn').count(), 2);
      await verifyWidth(page, width);
      await button.click();
      assert.equal(await meter.getAttribute('aria-valuenow'), '14.2');
      assert.equal(await label.innerText(), '上下文 14.2% · 36.7k / 258.4k · 已压缩 1 次');
      assert.ok(await handoff.isHidden());
      assert.match(await label.getAttribute('title'), /已压缩 1 次/);
      assert.ok(await badge.isHidden() && await button.isEnabled());
      const turns = page.locator('.dialogue-turn');
      assert.equal(await turns.count(), 3);
      assert.equal(await turns.last().locator('.compact-mode-badge').innerText(), 'compact');
      assert.equal(await turns.last().locator('.prompt-header .sender').innerText(), '上下文压缩');
      assert.equal(await turns.last().locator('.step-tag').innerText(), '压缩');
      assert.equal(await turns.last().locator('.step-summary').innerText(), '229.0k → 36.7k (已释放 192.3k)');
      assert.match(await turns.last().locator('.turn-usage').innerText(), /上下文 14\.2%/);
      await verifyWidth(page, width);

      if (width < 780) await page.locator('#run-select').selectOption('history-sync');
      else {
        const row = page.locator('.sidebar-item').filter({ hasText: '跨窗口历史同步' });
        const pill = row.locator('.context-pill');
        assert.equal(await pill.getAttribute('data-status'), 'critical');
        assert.match(await pill.getAttribute('title'), /建议交接开新对话/);
        await row.click();
      }
      assert.equal(await label.innerText(), '上下文 72% · 186.0k / 258.4k · 缓存 96% · 已压缩 2 次');
      assert.equal(await badge.innerText(), '建议交接换新');
      assert.equal(await badge.getAttribute('data-status'), 'critical');
      assert.equal(await handoff.innerText(), '复制交接');
      await verifyWidth(page, width);
      await handoff.click();
      assert.equal(await handoff.innerText(), '已复制');
      const copied = await page.evaluate(() => window.copied);
      for (const part of ['omit resume_thread_id', 'bridge-sync', 'compacted 2x', 'src/run-store.js', '还需在两个窗口验证']) {
        assert.ok(copied.includes(part), part);
      }
    }
  });
}

test('legacy settings keep global controls usable until the MCP server reconnects', async t => {
  const { page, panel, nextPoll, deliver } = await openMonitor(t, browser, {}, { multi: true, initiallyHidden: true });
  // Install the pre-scope contract before the first state snapshot.
  await page.evaluate(() => {
    const call = window.fixtureTool;
    window.fixtureTool = async params => {
      if (params.name === 'app_get_state') {
        const result = await call(params);
        const { activeScope, overrideKeys, targetWorkspaceKey, targetConversationKey,
          hasWorkspaceOverride, hasConversationOverride, ...flat } = result.structuredContent.settingsSummary;
        result.structuredContent.settingsSummary = flat;
        return result;
      }
      if (params.name === 'app_update_settings') {
        const allowed = ['model', 'reasoning_effort', 'service_tier', 'policy_mode'];
        const unknown = Object.keys(params.arguments).find(key => !allowed.includes(key));
        if (unknown) return { isError: true, content: [{ type: 'text', text: 'Unknown argument: ' + unknown }] };
      } else if (params.name === 'app_get_settings') params = { ...params, arguments: {} };
      else return call(params);
      const { settings, localConfig, availableModels, effectivePreview } = (await call(params)).structuredContent;
      return { content: [], structuredContent: { settings, localConfig, availableModels, effectivePreview } };
    };
  });
  await panel.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible' });
    Object.defineProperty(document, 'hidden', { value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const trigger = panel.locator('#settings-trigger');
  const drawer = panel.locator('#settings-panel');
  const model = drawer.locator('#settings-model');
  const status = drawer.locator('#settings-status');
  await trigger.locator('.trigger-options:not(:empty)').waitFor();
  const initialScope = await trigger.locator('.trigger-scope').textContent();
  await trigger.click();
  await drawer.waitFor();
  await status.filter({ hasText: '正在读取设置' }).waitFor({ state: 'detached' });
  assert.equal(await status.textContent(), '');
  assert.equal(initialScope, '全局');
  assert.ok(await panel.locator('.workspace-group .sidebar-item').filter({ hasText: 'Release review' }).isVisible());
  assert.deepEqual(await model.evaluate(el => Array.from(el.options, option => option.value)), ['auto', 'fixture-mini', 'fixture-full']);
  assert.ok(await drawer.locator('[data-scope=global][aria-pressed=true]').isEnabled());
  for (const scope of ['conversation', 'workspace']) {
    const tab = drawer.locator('[data-scope=' + scope + ']');
    assert.ok(await tab.isDisabled());
    assert.equal(await tab.getAttribute('title'), '后台插件服务尚未重启，重连 Codex Live Bridge 后可启用按对话/工作区独立配置');
  }
  assert.equal(await drawer.locator('#settings-scope-hint').textContent(),
    '当前编辑：全局默认（后台服务尚未重连，重连 Codex Live Bridge 插件后即可按对话/工作区独立配置）');
  // A missing conversation key and a null one represent the same global settings.
  await deliver(await nextPoll());
  await nextPoll();
  assert.equal(await page.evaluate(() => window.requests.filter(r => r.params?.name === 'app_get_settings').length), 1);
  assert.ok(await model.isEnabled());
  await model.selectOption('fixture-full');
  await status.filter({ hasText: '已保存' }).waitFor();
  assert.equal(await model.inputValue(), 'fixture-full');
  for (const selector of ['[data-effort=ultra]', '[data-tier=priority]', '[data-policy=cap]', '#settings-reset']) {
    const control = drawer.locator(selector);
    assert.ok(await control.isEnabled());
    await control.click();
    await status.filter({ hasText: '已保存' }).waitFor();
    if (selector !== '#settings-reset') assert.equal(await control.getAttribute('aria-pressed'), 'true');
  }
  assert.equal(await model.inputValue(), 'auto');
  assert.deepEqual(await page.evaluate(() => window.requests.filter(r => r.params?.name === 'app_update_settings')
    .map(r => r.params.arguments)), [
    { model: 'fixture-full' }, { reasoning_effort: 'ultra' }, { service_tier: 'priority' }, { policy_mode: 'cap' },
    { model: 'auto', reasoning_effort: 'auto', service_tier: 'auto', policy_mode: 'enforce' },
  ]);
});

test('a new active run outside the workspace filter cannot redirect a settings edit', async t => {
  const { page, panel, store, call, live, deliver } = await openMonitor(t, browser, {}, { multi: true });
  const key = 'e:/qa project';
  await panel.locator('.workspace-filter:visible').selectOption(key);
  await page.waitForFunction(key => window.held.some(p => p.params.arguments.workspace_key === key), key);
  const pending = await page.evaluate(key => window.held.find(p => p.params.arguments.workspace_key === key), key);
  assert.equal(pending.params.arguments.selected_run_id, live.runId);
  await panel.locator('#settings-trigger').click();
  const other = store.createRun({ cwd: '/work/other', title: 'New run', conversationId: 'other-topic' });
  await deliver(pending, await call(pending.params));
  await panel.locator('.active-run').filter({ hasText: 'New run' }).waitFor();
  assert.equal(await panel.locator('#run-title').innerText(), 'Release review');
  await panel.locator('#settings-model').selectOption('fixture-full');
  await panel.locator('#settings-trigger [data-scope=conversation]').waitFor();
  const get = async run_id => (await call({ name: 'app_get_settings', arguments: { run_id } })).structuredContent;
  const saved = await get(live.runId);
  assert.deepEqual(saved.overrideKeys.conversations, ['conv:e:/qa project::release']);
  assert.equal(saved.settings.model, 'fixture-full');
  assert.equal((await get(other.runId)).settings.model, 'auto');
});

test('the live drawer ignores delayed reads and saves only to the selected conversation', async t => {
  const { page, panel, call, live, previous } = await openMonitor(t, browser, {}, { multi: true });
  const trigger = panel.locator('#settings-trigger');
  const model = panel.locator('#settings-model');
  const drawer = panel.locator('#settings-panel');
  const row = text => panel.locator('.workspace-group .sidebar-item').filter({ hasText: text });
  await page.evaluate(() => {
    const original = window.fixtureTool;
    window.fixtureTool = async params => {
      const result = await original(params);
      if (params.name !== 'app_get_settings' || window.replyLater) return result;
      return new Promise(resolve => { window.replyLater = () => resolve(result); });
    };
  });
  await trigger.click();
  await page.waitForFunction(() => !!window.replyLater);
  await row(previous.title).click();
  await drawer.locator('[data-scope=workspace][aria-pressed=true]').waitFor();
  await page.evaluate(() => window.replyLater());
  await model.selectOption('fixture-mini');
  await trigger.locator('[data-scope=workspace]').waitFor();
  await row('Release review').click();
  await drawer.locator('[data-scope=workspace][aria-pressed=true]:enabled').waitFor();
  await drawer.locator('[data-scope=conversation]').click();
  await model.selectOption('fixture-full');
  await trigger.locator('[data-scope=conversation]').waitFor();
  const get = async args => (await call({ name: 'app_get_settings', arguments: args })).structuredContent;
  assert.equal((await get({ run_id: live.runId })).settings.model, 'fixture-full');
  assert.equal((await get({ run_id: previous.runId })).settings.model, 'fixture-mini');
  assert.equal((await get({})).settings.model, 'auto');
  await drawer.locator('#settings-reset').click();
  await trigger.locator('[data-scope=workspace]').waitFor();
  assert.equal((await get({ run_id: live.runId })).settings.model, 'fixture-mini');
  assert.ok(await drawer.isVisible());
});

test('host capabilities gate reminders and compaction respects pending RPCs and running turns', async t => {
  const { page, panel, store, live, nextPoll, call, deliver } = await openMonitor(t, browser, { updateModelContext: { text: {} } });
  const compact = panel.locator('#btn-compact');
  const remind = panel.locator('#btn-remind-compact');
  assert.ok(await compact.isDisabled() && await remind.isHidden());
  assert.match(await compact.getAttribute('title'), /无持久 threadId/);
  assert.equal(await panel.locator('#context-label').innerText(), '上下文 待统计');
  const threadId = 'fixture-telemetry';
  store.addEvent(live.runId, { kind: 'thread_started', data: { threadId } });
  store.updateRunContext(live.runId, computeContextTelemetry({ usedTokens: 85, windowTokens: 100 }));
  let pending = await nextPoll();
  await deliver(pending, await call(pending.params));
  await remind.waitFor();
  assert.ok(await compact.isDisabled());
  await remind.click();
  await remind.filter({ hasText: '已提醒' }).waitFor();
  const text = await page.evaluate(() => window.requests.find(r => r.method === 'ui/update-model-context').params.content[0].text);
  assert.match(text, /85% context.*codex_compact\(\{"thread_id":"fixture-telemetry"\}\)/);

  store.finishRun(live.runId, { status: 'completed', exitCode: 0 });
  pending = await nextPoll();
  await deliver(pending, await call(pending.params));
  await panel.waitForFunction(() => !document.getElementById('btn-compact').disabled);
  await page.evaluate(() => {
    const dispatch = window.fixtureTool;
    window.fixtureTool = params => params.name === 'app_compact_thread'
      ? new Promise(resolve => { window.resolveCompact = resolve; }) : dispatch(params);
  });
  await compact.click();
  await page.waitForFunction(() => !!window.resolveCompact);
  const args = await page.evaluate(() => window.requests.find(r => r.params?.name === 'app_compact_thread').params.arguments);
  assert.deepEqual(args, { run_id: live.runId, thread_id: threadId });
  assert.equal(await compact.innerText(), '压缩中…');
  assert.ok(await compact.isDisabled());
  const started = store.createRun({ ...live, mode: 'compact', sandbox: 'read-only', resumedFromThreadId: threadId });
  store.addEvent(started.runId, { kind: 'thread_started', data: { threadId } });
  await page.evaluate(run => window.resolveCompact({ content: [], structuredContent: { action: 'compacting', run } }), store.getRun(started.runId));
  await panel.locator('.dialogue-turn .compact-mode-badge:visible').waitFor();
  assert.equal(await compact.innerText(), '压缩中…');
  assert.ok(await compact.isDisabled());
});

test('a high post-compact reading overrides a normal badge and sends a handoff reminder', async t => {
  const { page, panel, store, live, nextPoll, call, deliver } = await openMonitor(t, browser, { updateModelContext: { text: {} } });
  const threadId = 'fixture-handoff';
  store.addEvent(live.runId, { kind: 'thread_started', data: { threadId } });
  store.updateRunContext(live.runId, computeContextTelemetry({
    usedTokens: 650, afterCompactTokens: 650, windowTokens: 1000, compactionCount: 1,
  }));
  const pending = await nextPoll();
  await deliver(pending, await call(pending.params));
  const remind = panel.locator('#btn-remind-compact');
  await remind.filter({ hasText: '提醒交接换新' }).waitFor();
  assert.equal(await panel.locator('#context-badge').innerText(), '建议交接换新');
  assert.equal(await panel.locator('.active-run .context-pill').getAttribute('data-status'), 'critical');
  await page.setViewportSize({ width: 360, height: 800 });
  await verifyWidth(panel, 360);
  await remind.click();
  await remind.filter({ hasText: '已提醒' }).waitFor();
  const instruction = await page.evaluate(() => window.requests.find(r => r.method === 'ui/update-model-context').params.content[0].text);
  assert.match(instruction, /fixture-handoff.*65%.*fresh Codex thread.*omit resume_thread_id/);
  assert.doesNotMatch(instruction, /codex_compact/);
});

test('an ephemeral turn shows its token count without resume, compact or reminder actions', async t => {
  const { panel, store, live, nextPoll, call, deliver } = await openMonitor(t, browser, { updateModelContext: { text: {} } });
  store.addEvent(live.runId, { kind: 'thread_started', data: { threadId: 'temporary-id' } });
  store.updateRunContext(live.runId, computeContextTelemetry({ usedTokens: 90, windowTokens: 100 }));
  const pending = await nextPoll();
  const result = await call(pending.params);
  result.structuredContent.runs.find(r => r.runId === live.runId).ephemeral = true;
  result.structuredContent.selectedRun.ephemeral = true;
  await deliver(pending, result);
  await panel.locator('#context-label').filter({ hasText: '90%' }).waitFor();
  assert.match(await panel.locator('#btn-compact').getAttribute('title'), /无持久 threadId/);
  assert.ok(await panel.locator('#btn-compact').isDisabled());
  assert.ok(await panel.locator('#btn-remind-compact').isHidden());
  assert.ok(await panel.locator('#btn-resume').isHidden());
});
