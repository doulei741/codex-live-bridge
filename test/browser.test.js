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
  test(`context indicators and one-click demo compaction fit each width in ${theme} mode`, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    const demo = pathToFileURL(path.join(__dirname, '../dist/ui.html'));
    demo.search = 'demo=1&theme=' + theme;
    for (const width of [360, 520, 780, 1024]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(demo.href);
      const bar = page.locator('#context-bar');
      const meter = bar.getByRole('progressbar');
      const button = bar.locator('#btn-compact');
      const badge = bar.locator('#context-badge');
      const label = bar.locator('#context-label');
      await bar.waitFor();
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      assert.equal(await label.innerText(), '上下文 42.7% · 110.4k / 258.4k');
      assert.equal(await meter.getAttribute('aria-valuenow'), '42.7');
      assert.equal(await meter.getAttribute('aria-valuemin'), '0');
      assert.equal(await meter.getAttribute('aria-valuemax'), '100');
      assert.ok(await badge.isHidden() && await button.isDisabled());
      assert.match(await button.getAttribute('title'), /等待当前轮次/);
      assert.equal(await page.locator('.active-run .context-pill:visible').count(), 1);
      await page.locator('.active-run').filter({ hasText: 'roadshow-ppt' }).click();
      assert.equal(await badge.innerText(), '建议压缩');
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
      assert.equal(await meter.getAttribute('aria-valuenow'), '88.6');
      assert.ok(await button.isEnabled() && await bar.locator('#btn-remind-compact').isHidden());
      assert.match(await label.getAttribute('title'), /剩余 29\.4k tokens.*Codex rollout.*0 次/);
      assert.equal(await page.locator('.dialogue-turn').count(), 2);
      await verifyWidth(page, width);
      await button.click();
      assert.equal(await meter.getAttribute('aria-valuenow'), '14.2');
      assert.equal(await label.innerText(), '上下文 14.2% · 36.7k / 258.4k');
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
    }
  });
}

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
