'use strict';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { launchBrowser, openMonitor, command, filePath, output } = require('./host.cjs');

let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

test('streamed command revisions preserve the output node, selected text and scroll position', async t => {
  const { page, panel, nextPoll, deliver, call, updateCommand } = await openMonitor(t, browser);
  await panel.locator('.rail-toggle').click();
  const pre = panel.locator('pre.cmd-output');
  await pre.evaluate(node => {
    window.originalPre = node;
    window.originalRow = node.closest('article');
    node.scrollTop = 80;
    window.originalScroll = node.scrollTop;
    const range = document.createRange();
    range.setStart(node.firstChild, 0);
    range.setEnd(node.firstChild, 'Output line 0'.length);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  const pending = await nextPoll();
  updateCommand(2);
  await deliver(pending, await call(pending.params));
  await pre.filter({ hasText: 'Progress 2' }).waitFor();
  const state = await pre.evaluate(node => ({
    sameNode: node === window.originalPre, sameRow: node.closest('article') === window.originalRow,
    selection: String(getSelection()), scroll: node.scrollTop, originalScroll: window.originalScroll,
  }));
  assert.ok(state.sameNode && state.sameRow);
  assert.equal(state.selection, 'Output line 0');
  assert.ok(state.originalScroll > 0);
  assert.equal(state.scroll, state.originalScroll);
  await page.setViewportSize({ width: 1000, height: 480 });
  const viewport = panel.locator('#stream-viewport');
  assert.ok(await viewport.evaluate(el => el.scrollHeight - el.clientHeight > 36));
  await viewport.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  await panel.locator('#active-bar').waitFor();
  assert.match(await panel.locator('#active-step').textContent(), /npm test/);
  await panel.locator('#btn-jump-live').click();
  await panel.locator('#active-bar').waitFor({ state: 'hidden' });
});

test('switch and kill ignore stale poll responses and immediately refresh the selected run', async t => {
  const { page, panel, live, previous, nextPoll, deliver } = await openMonitor(t, browser);
  const beforeSwitch = await nextPoll();
  await panel.locator('#btn-expand-all').press('j');
  const title = panel.locator('#run-title');
  await title.filter({ hasText: previous.title }).waitFor();
  // Rendering the selected title is synchronous, postMessage to the host is not.
  await page.waitForFunction(id => window.requests.some(({ params }) =>
    params?.name === 'app_get_state' && params.arguments.selected_run_id === id && params.arguments.wait_ms === 0), previous.runId);
  await deliver(beforeSwitch);
  assert.equal(await title.textContent(), previous.title);
  await panel.getByText('Reviewed', { exact: true }).waitFor();

  await panel.locator('#btn-export').press('k');
  await title.filter({ hasText: live.title }).waitFor();
  const beforeKill = await nextPoll();
  await panel.locator('#btn-kill').click();
  await panel.locator('#btn-kill').waitFor({ state: 'hidden' });
  await deliver(beforeKill);
  assert.ok(!await panel.locator('#btn-kill').isVisible());
  assert.equal(await page.evaluate(() => window.requests.filter(({ params }) => params?.name === 'app_kill_run').length), 1);
});

const fileMethod = 'com.google.antigravity/toggle-aux-pane';

test('concurrent CLI activity is selectable from both layouts, read-only, and timed while viewing history', async t => {
  const { page, panel, live, previous, store, nextPoll, deliver, call } = await openMonitor(t, browser);
  const pending = await nextPoll();
  const cli = { ...live, runId: 'ext-fixture', threadId: 'fixture', title: 'CLI audit', source: 'external',
    model: 'fixture-full', reasoningEffort: 'ultra', serviceTier: 'ultrafast', configSource: null,
    cwd: '/work/payments', startedAt: live.startedAt - 20000, eventCount: 1 };
  store.upsertExternal(cli, [{ seq: 1, ts: cli.startedAt, kind: 'agent_message', data: { text: 'CLI reply' } }]);
  await deliver(pending, await call(pending.params));
  await panel.locator('#active-runs-label').filter({ hasText: '运行中 (2)' }).waitFor();
  const cards = panel.locator('#active-runs-strip .active-run');
  assert.equal(await cards.count(), 2);
  assert.match(await cards.filter({ hasText: live.title }).locator('.active-config').innerText(), /fixture-mini · high · 快速/);
  assert.match(await cards.filter({ hasText: 'CLI audit' }).locator('.active-config').innerText(), /fixture-full · ultra · 超快/);
  assert.deepEqual(await panel.locator('.sidebar-item').filter({ hasText: 'CLI audit' }).locator('.sidebar-config').allInnerTexts(),
    ['fixture-full · ultra · 超快', 'fixture-full · ultra · 超快']);
  const groups = panel.locator('details.workspace-group');
  assert.equal(await groups.count(), 2);
  assert.match((await groups.locator('summary').allTextContents()).join(' '), /QA project/);
  await cards.filter({ hasText: 'CLI audit' }).click();
  await panel.locator('#run-title').filter({ hasText: 'CLI audit' }).waitFor();
  const cliCard = await cards.filter({ hasText: 'CLI audit' }).textContent();
  assert.ok(cliCard.includes('payments') && cliCard.includes('外部 CLI'));
  assert.equal(await panel.locator('.speed-badge').innerText(), '超快');
  assert.equal(await panel.locator('#btn-kill').isDisabled(), true);
  assert.match(await panel.locator('#btn-kill').getAttribute('title'), /终端|只读/);
  await page.setViewportSize({ width: 360, height: 800 });
  const select = panel.locator('#run-select');
  const selectGroups = await select.locator('optgroup').evaluateAll(groups => groups.map(g => g.label));
  assert.match(selectGroups.join(' '), /QA project/);
  await select.selectOption(previous.runId);
  await panel.locator('#run-title').filter({ hasText: previous.title }).waitFor();
  assert.ok(!await panel.locator('#btn-kill').isVisible());
  const times = await cards.locator('.active-timer').allTextContents();
  await panel.waitForFunction(old => [...document.querySelectorAll('.active-timer')].every((n, i) => n.textContent !== old[i]), times);
  await cards.filter({ hasText: live.title }).click();
  await panel.locator('#run-title').filter({ hasText: live.title }).waitFor();
  assert.equal(await panel.locator('#btn-kill').isEnabled(), true);
});

test('global settings controls dispatch partial RPC updates and sync across a held poll and another pane', async t => {
  const { page, panel, nextPoll, deliver, call, live } = await openMonitor(t, browser);
  const pending = await nextPoll();
  const trigger = panel.locator('#settings-trigger');
  await trigger.click();
  const scope = value => panel.locator(`#settings-scopes [data-scope="${value}"]`);
  assert.ok(await scope('conversation').isDisabled());
  await scope('global').click();
  const model = panel.locator('#settings-model');
  await model.selectOption('fixture-mini');
  await trigger.filter({ hasText: 'fixture-mini' }).waitFor();
  assert.ok(await panel.locator('[data-effort=ultra]').isDisabled());
  const tier = value => panel.locator(`#settings-tiers [data-tier="${value}"]`);
  assert.deepEqual(await panel.locator('#settings-tiers button:visible').allTextContents(), ['自动', '标准', '快速', '超快']);
  assert.equal(await tier('ultrafast').isDisabled(), true);
  await panel.locator('[data-effort=high]').click();
  await tier('priority').click();
  await trigger.filter({ hasText: 'fixture-mini · high · 快速' }).waitFor();
  assert.match(await panel.locator('#settings-preview').innerText(), /fixture-mini · high · 快速/);
  await panel.locator('[data-policy=cap]').click();
  await trigger.filter({ hasText: 'fixture-mini · medium · 标准' }).waitFor();
  await panel.locator('#settings-status').filter({ hasText: '已保存' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.requests.filter(r => r.params?.name === 'app_update_settings').map(r => r.params.arguments)),
    [{ model: 'fixture-mini' }, { reasoning_effort: 'high' }, { service_tier: 'priority' }, { policy_mode: 'cap' }]
      .map(patch => ({ scope: 'global', run_id: live.runId, ...patch })));
  await deliver(pending);
  assert.match(await trigger.textContent(), /fixture-mini · medium · 标准/);
  const fresh = await nextPoll();
  await call({ name: 'app_update_settings', arguments: { model: 'fixture-full', policy_mode: 'default' } });
  await deliver(fresh, await call(fresh.params));
  await panel.waitForFunction(() => document.querySelector('#settings-model').value === 'fixture-full');
  assert.ok(await panel.locator('[data-effort=ultra]').isEnabled());
  assert.equal(await tier('ultrafast').isEnabled(), true);
  assert.match(await tier('ultrafast').getAttribute('title'), /Fixture minimum latency/);
  await tier('ultrafast').click();
  await trigger.filter({ hasText: 'fixture-full · high · 超快' }).waitFor();
  await model.selectOption('fixture-mini');
  await trigger.filter({ hasText: 'fixture-mini · high · 快速' }).waitFor();
  assert.equal(await tier('ultrafast').isDisabled(), true);
  await panel.locator('#settings-reset').click();
  await panel.waitForFunction(() => document.querySelector('#settings-model').value === 'auto');
  assert.equal(await panel.locator('[data-effort=auto]').getAttribute('aria-pressed'), 'true');
  assert.equal(await tier('auto').getAttribute('aria-pressed'), 'true');
  const reset = await page.evaluate(() => window.requests.filter(r => r.params?.name === 'app_update_settings').at(-1).params.arguments);
  assert.deepEqual([reset.model, reset.reasoning_effort, reset.service_tier], ['auto', 'auto', 'auto']);
});
test('advertised host actions send the selected file and context, and clipboard exports include the run', async t => {
  const { page, panel, live } = await openMonitor(t, browser, {
    experimental: { [fileMethod]: {} }, updateModelContext: { text: {} },
  });
  await page.evaluate(() => { window.fileResult = { isError: false, tabId: 'fixture' }; });
  await panel.locator('.edited-files-card .open-file').click();
  await panel.locator('#btn-attach').click();
  await page.waitForFunction(() => window.requests.some(req => req.method === 'ui/update-model-context'));
  const calls = await page.evaluate(() => window.requests);
  assert.deepEqual(calls.find(req => req.method === fileMethod).params,
    { tabType: 'fileView', uri: 'file:///E:/QA%20project/src/first%20file%231.ts' });
  assert.equal(await panel.evaluate(() => window.copied), undefined);
  const context = calls.find(req => req.method === 'ui/update-model-context').params.content[0].text;
  for (const field of [live.runId, 'running', filePath]) assert.ok(context.includes(field), field);

  await panel.locator('.rail-toggle').click();
  await panel.getByRole('button', { name: '复制命令', exact: true }).click();
  assert.equal(await panel.evaluate(() => window.copied), command);
  await panel.getByRole('button', { name: '复制输出', exact: true }).click();
  assert.equal(await panel.evaluate(() => window.copied), output + '\nProgress 1');
  await panel.locator('#btn-export').click();
  const report = await panel.evaluate(() => window.copied);
  for (const field of [live.title, live.prompt, command, 'Progress 1', filePath]) assert.ok(report.includes(field), field);
  assert.match(report, /Speed \/ 速度[^\n]*快速/);
  // A falsy number would take the success branch without SDK result validation.
  await page.evaluate(() => { window.fileResult = { isError: 0 }; });
  await panel.locator('.rail-content .file-chip').click();
  await panel.waitForFunction(file => window.copied === file, filePath);
});

test('unsupported hosts offer file-path copy and hide conversation attachment', async t => {
  const { page, panel } = await openMonitor(t, browser);
  assert.ok(!await panel.locator('#btn-attach').isVisible());
  await panel.locator('.edited-files-card .open-file').click();
  assert.equal(await panel.evaluate(() => window.copied), filePath);
  const methods = await page.evaluate(() => window.requests.map(req => req.method));
  assert.ok(!methods.includes(fileMethod));
  assert.ok(!methods.includes('ui/update-model-context'));
});

test('a resumed thread hydrates both turns, keeps command outputs lazy, and exports the whole dialogue', async t => {
  const { page, panel, first, live, nextPoll } = await openMonitor(t, browser, {}, { multi: true });
  await nextPoll();
  const turns = panel.locator('.dialogue-turn');
  const older = turns.nth(0);
  const newer = turns.nth(1);
  await older.locator('.prompt-body').filter({ hasText: 'Requirement 6' }).waitFor();
  assert.deepEqual(await turns.evaluateAll(nodes => nodes.map(n => n.dataset.runId)), [first.runId, live.runId]);
  assert.equal(await older.locator('.sender').first().textContent(), 'Gemini');
  assert.match(await older.locator('.reply-body').innerText(), /Ready for the follow-up/);
  const reads = () => page.evaluate(id => window.requests.filter(r => r.params?.name === 'app_get_state'
    && r.params.arguments.selected_run_id === id).map(r => r.params.arguments), first.runId);
  assert.deepEqual(await reads(), []);
  assert.match(await newer.locator('.prompt-bubble').textContent(), /第 2 轮/);
  assert.match(await newer.locator('.model-line').innerText(), /fixture-mini/);
  assert.match(await newer.locator('.model-line').innerText(), /high/);
  assert.equal(await older.locator('.speed-badge').innerText(), '标准');
  assert.equal(await newer.locator('.speed-badge').innerText(), '快速');
  assert.equal(await newer.locator('.policy-badge').isVisible(), true);
  assert.equal(await older.locator('.prompt-body').textContent(), first.prompt.split('\n').slice(0, 10).join('\n'));
  await older.getByRole('button', { name: /展开完整提示词.*11 行/ }).click();
  assert.equal(await older.locator('.prompt-body').textContent(), first.prompt);
  await newer.getByRole('button', { name: '复制', exact: true }).click();
  assert.equal(await panel.evaluate(() => window.copied), live.prompt);
  assert.equal(await newer.locator('.rail-toggle').getAttribute('aria-expanded'), 'false');
  assert.match(await newer.locator('.rail-toggle').innerText(), /思考中 · npm test/);
  assert.match(await older.locator('.rail-toggle').innerText(), /思考了 .*1 条命令/);
  assert.equal(await older.locator('.rail-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(await older.locator('pre.cmd-output').count(), 0);
  await older.locator('.rail-toggle').click();
  assert.equal(await older.locator('pre.cmd-output').count(), 0);
  await older.getByRole('button', { name: /node --version/ }).click();
  assert.deepEqual((await reads()).map(r => [r.after_seq, r.limit]), [[0, 200]]);
  assert.equal(await older.locator('pre.cmd-output').textContent(), 'Round-one command output');
  await older.locator('.rail-toggle').click();
  assert.equal(await older.locator('pre.cmd-output').count(), 0);
  assert.equal(await older.locator('.reply-body strong').textContent(), 'Round one');
  await older.getByRole('button', { name: '复制代码' }).click();
  assert.equal((await panel.evaluate(() => window.copied)).trim(), 'const success = true;');
  await newer.getByRole('button', { name: '导出' }).click();
  const report = await panel.evaluate(() => window.copied);
  for (const fragment of [first.prompt, live.prompt, 'Round-one command output', 'Progress 1']) assert.ok(report.includes(fragment), fragment);
  assert.ok(report.indexOf(first.prompt) < report.indexOf(live.prompt));
});

async function changeVisibility(panel, state) {
  await panel.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value });
    Object.defineProperty(document, 'hidden', { configurable: true, value: value === 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

test('15 completed rounds hydrate in one response and only requested logs are fetched', async t => {
  const { page, panel, store, live, first } = await openMonitor(t, browser, {}, { multi: true, initiallyHidden: true });
  store.finishRun(live.runId, { status: 'completed', finalOutput: 'Checks complete' });
  const ids = [];
  for (let i = 3; i <= 15; i++) {
    const { runId } = store.createRun({ ...live, prompt: 'Gemini prompt ' + i, title: 'Follow-up ' + i });
    ids.push(runId);
    store.recordSteer(runId, 'Guidance ' + i);
    for (let j = 0; j < 770; j++) store.addEvent(runId, {
      kind: 'command', status: 'completed', data: { command: 'step-' + i + '-' + j, output: 'log' },
    });
    store.finishRun(runId, { status: 'completed', finalOutput: 'GPT answer ' + i });
  }
  await changeVisibility(panel, 'visible');
  const reads = () => page.evaluate(() => window.requests.filter(r => r.params?.name === 'app_get_state')
    .map(r => r.params.arguments));
  await panel.locator('.dialogue-turn').nth(14).waitFor();
  assert.equal((await reads()).length, 1);
  assert.equal((await reads())[0].detail_only, true);
  const body = await panel.locator('#timeline').innerText();
  for (let i = 3; i <= 15; i++) {
    assert.ok(body.includes('Gemini prompt ' + i));
    assert.ok(body.includes('GPT answer ' + i));
    assert.ok(body.includes('Guidance ' + i));
  }
  assert.ok(body.includes(first.prompt.split('\n')[0]) && body.includes('Ready for the follow-up.'));
  assert.ok(body.includes(live.prompt) && body.includes('Checks complete'));
  assert.doesNotMatch(body, /正在读取提示词/);
  assert.equal(await panel.locator('.step-row').count(), 0);
  const older = panel.locator('.dialogue-turn[data-run-id="' + ids[0] + '"]');
  await older.locator('.rail-toggle').click();
  await older.getByText('step-3-769', { exact: true }).waitFor();
  const loaded = (await reads()).filter(a => !a.detail_only);
  assert.deepEqual(loaded.map(r => r.after_seq), [0, 200, 400, 600]);
  assert.ok(loaded.every(a => a.selected_run_id === ids[0]));
  assert.equal(await older.locator('.steer-bubble').count(), 1);
});

test('a pane opened hidden requests its first snapshot on reveal', async t => {
  const { page, panel, live } = await openMonitor(t, browser, {}, { initiallyHidden: true });
  assert.equal(await page.evaluate(() => window.requests.some(r => r.params?.name === 'app_get_state')), false);
  await changeVisibility(panel, 'visible');
  await panel.locator('#run-title').filter({ hasText: live.title }).waitFor();
  assert.equal(await page.evaluate(() => window.requests.find(r => r.params?.name === 'app_get_state').params.arguments.wait_ms), 0);
});

test('a stop acknowledged while hidden refreshes the terminal turn on reveal', async t => {
  const { page, panel } = await openMonitor(t, browser);
  await page.evaluate(() => {
    const reply = window.reply;
    window.reply = (id, result) => {
      if (result?.structuredContent?.killed) window.releaseStop = () => reply(id, result);
      else reply(id, result);
    };
  });
  await panel.locator('#btn-kill').click();
  await page.waitForFunction(() => typeof window.releaseStop === 'function');
  await changeVisibility(panel, 'hidden');
  await page.evaluate(() => window.releaseStop());
  await panel.waitForFunction(() => document.querySelector('#btn-kill').textContent === '中止');
  await changeVisibility(panel, 'visible');
  await panel.locator('#status-dot.killed').waitFor();
  assert.equal(await panel.locator('#btn-kill').isVisible(), false);
});

test('a hidden pane ignores pending telemetry and refreshes immediately when visible', async t => {
  const { page, panel, live, nextPoll, deliver, call, updateCommand } = await openMonitor(t, browser);
  const pending = await nextPoll();
  await panel.locator('.rail-toggle').click();
  const count = () => page.evaluate(() => window.requests.filter(r => r.params?.name === 'app_get_state').length);
  await changeVisibility(panel, 'hidden');
  const before = await count();
  updateCommand(2);
  await deliver(pending, await call(pending.params));
  await panel.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await count(), before);
  assert.doesNotMatch(await panel.locator('.cmd-output').textContent(), /Progress 2/);
  await changeVisibility(panel, 'visible');
  await panel.locator('.cmd-output').filter({ hasText: 'Progress 2' }).waitFor();
  const resumed = await page.evaluate(offset => window.requests.filter(r => r.params?.name === 'app_get_state').slice(offset), before);
  assert.equal(resumed[0].params.arguments.wait_ms, 0);
  assert.equal(resumed[0].params.arguments.selected_run_id, live.runId);
});

for (const theme of ['light', 'dark']) {
  test(`demo search, filters and command controls fit pane and global widths in ${theme} mode`, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    const demo = pathToFileURL(path.resolve(__dirname, '../../dist/ui.html'));
    demo.search = 'demo=1&theme=' + theme;
    await page.goto(demo.href);
    await page.locator('#timeline article').first().waitFor();
    assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
    for (const width of [360, 520, 780, 1024]) {
      await page.setViewportSize({ width, height: 800 });
      assert.equal(await page.locator('#sidebar').isVisible(), width >= 780);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      const outside = await page.evaluate(() => Array.from(document.body.querySelectorAll('*')).some(el => {
        const { left, right, width } = el.getBoundingClientRect();
        return width && (left < -1 || right > innerWidth + 1);
      }));
      assert.equal(outside, false, 'Content exceeded the ' + width + 'px viewport');
      assert.equal(await page.locator('#active-runs-strip .active-run:visible').count(), 2);
      const workspace = page.locator('.workspace-filter:visible');
      const options = await workspace.locator('option').evaluateAll(items => items.map(item => ({ label: item.label, value: item.value })));
      for (const name of ['全部工作区', 'codex-bridge', 'roadshow-ppt', 'robot-sim']) {
        assert.ok(options.some(o => o.label.includes(name)), name);
      }
      await workspace.selectOption(options.find(o => o.label.includes('roadshow-ppt')).value);
      if (width >= 780) {
        const group = page.locator('details.workspace-group:visible');
        assert.equal(await group.count(), 1);
        assert.match(await group.locator('summary').textContent(), /roadshow-ppt/);
        const open = await group.evaluate(el => el.open);
        await group.locator('summary').click();
        assert.equal(await group.evaluate(el => el.open), !open);
      } else {
        assert.ok((await page.locator('#run-select optgroup').evaluateAll(items => items.map(item => item.label)))
          .some(label => label.includes('roadshow-ppt')));
      }
      assert.equal(await page.locator('#active-runs-strip .active-run:visible').count(), 2);
      await workspace.selectOption(options.find(o => o.label.includes('全部工作区')).value);
      await page.locator('#active-runs-strip .active-run').filter({ hasText: 'codex-bridge' }).click();
      await page.locator('#settings-trigger').click();
      await page.locator('#settings-model').selectOption('gpt-6.2-astra');
      await page.locator('[data-effort=ultra]').click();
      await page.locator('[data-policy=default]').click();
      await page.locator('[data-tier=ultrafast]').click();
      assert.match(await page.locator('#settings-preview').textContent(), /gpt-6.2-astra · ultra · 超快/);
      await page.locator('#settings-model').selectOption('gpt-6.1-terra');
      assert.ok(await page.locator('[data-tier=ultrafast]').isDisabled());
      assert.match(await page.locator('#settings-preview').textContent(), /gpt-6.1-terra · \w+ · 快速/);
      await page.locator('#settings-model').selectOption('gpt-6.2-astra');
      await page.locator('[data-tier=priority]').click();
      assert.equal(await page.evaluate(() => [...document.querySelectorAll('#settings-panel *, .topbar *')].some(el => {
        const r = el.getBoundingClientRect();
        return r.width && (r.left < -1 || r.right > innerWidth + 1);
      })), false, 'Settings overflow at ' + width);
      await page.locator('#settings-trigger').click();
      assert.match(await page.locator('#settings-trigger').textContent(), /gpt-6.2-astra · ultra · 快速/);
      assert.deepEqual(await page.locator('.speed-badge').allTextContents(), ['标准', '快速']);
    }
    await page.keyboard.press('/');
    const input = page.locator('#search-input');
    assert.ok(await input.evaluate(el => el === document.activeElement));
    await input.fill('npm test');
    assert.equal(await page.locator('#timeline article:visible').count(), 1);
    await page.keyboard.press('Escape');
    await page.locator('[data-filter=file]').click();
    assert.equal(await page.locator('#timeline article:visible').count(), 1);
    await page.locator('[data-filter=all]').click();
    await page.getByRole('button', { name: '全部展开' }).click();
    assert.equal(await page.locator('.cmd-detail:visible').count(), 3);
    assert.equal(await page.locator('#timeline details:not([open])').count(), 0);
    await page.getByRole('button', { name: '全部收起' }).click();
    assert.equal(await page.locator('.cmd-detail:visible').count(), 0);
    assert.equal(await page.locator('pre.cmd-output').count(), 0);
  });
}
