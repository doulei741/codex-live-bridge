'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { dispatch } = require('../../src/mcp-server');
const { RunStore } = require('../../src/run-store');

const filePath = 'src/first file#1.ts';
const command = '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "npm test"';
const output = Array.from({ length: 120 }, (_, i) => 'Output line ' + i).join('\n');

// Runs in the parent frame. Hold polling responses until the test chooses their
// delivery order, including responses a host had queued before cancellation.
function installHost({ capabilities, initiallyHidden }) {
  if (window !== window.top) {
    if (initiallyHidden) {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    }
    window.delivered = new Set();
    window.addEventListener('message', ({ data }) => {
      if (data?.jsonrpc === '2.0' && 'result' in data) window.delivered.add(data.id);
    });
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async text => { window.copied = text; } },
    });
    return;
  }
  window.requests = [];
  window.held = [];
  window.reply = (id, result) => document.querySelector('iframe').contentWindow
    .postMessage({ jsonrpc: '2.0', id, result }, location.origin);
  window.addEventListener('message', async ({ source, data: request }) => {
    if (source !== document.querySelector('iframe')?.contentWindow || request?.id == null) return;
    const { method, params, id } = request;
    window.requests.push(request);
    if (method === 'ui/initialize') {
      window.reply(id, {
        protocolVersion: params.protocolVersion, hostInfo: { name: 'Fixture', version: '1' },
        hostCapabilities: { serverTools: {}, ...capabilities }, hostContext: { theme: 'dark' },
      });
    } else if (method === 'tools/call') {
      const result = await window.fixtureTool(params);
      if (params.name === 'app_get_state' && params.arguments.wait_ms > 0) {
        window.held.push({ id, params, result });
      } else window.reply(id, result);
    } else if (method === 'com.google.antigravity/toggle-aux-pane') {
      window.reply(id, window.fileResult ?? {});
    } else window.reply(id, {});
  });
}

async function openMonitor(t, browser, capabilities = {}, { multi = false, initiallyHidden = false } = {}) {
  const store = new RunStore();
  const defaults = { mode: 'exec', model: 'fixture-mini', reasoningEffort: 'high', serviceTier: 'default',
    sandbox: 'read-only', cwd: 'E:\\QA project' };
  const previous = store.createRun({ ...defaults, title: 'Previous review', prompt: 'Review changes' });
  store.finishRun(previous.runId, { status: 'completed', exitCode: 0, finalOutput: '**Reviewed**' });
  const thread = multi ? { conversationId: 'release', conversationTitle: 'Release review' } : {};
  let first;
  if (multi) {
    first = store.createRun({ ...defaults, ...thread, title: 'Review the patch',
      prompt: Array.from({ length: 10 }, (_, i) => 'Requirement ' + (i + 1)).join('\n') });
    store.addEvent(first.runId, { kind: 'thread_started', data: { threadId: 'round-one' } });
    store.addEvent(first.runId, { itemId: 'build', kind: 'command', status: 'completed',
      data: { command: 'node --version', exitCode: 0, output: 'Round-one command output' } });
    store.addEvent(first.runId, { itemId: 'review', kind: 'agent_message',
      data: { phase: 'commentary', text: '**Round one**\n\n```js\nconst success = true;\n```' } });
    assert.equal(store.getRun(first.runId).finalOutput, '');
    store.finishRun(first.runId, { status: 'completed', exitCode: 0, finalOutput: 'Ready for the follow-up.' });
  }
  await new Promise(resolve => setTimeout(resolve, 5));
  const live = store.createRun({ ...defaults, ...thread, title: 'Live run', prompt: 'Check the build',
    serviceTier: 'priority', configSource: { serviceTierSource: 'plugin_cap', requestedServiceTier: 'ultrafast' },
    resumedFromThreadId: multi ? 'round-one' : undefined });
  const updateCommand = progress => store.addEvent(live.runId, {
    itemId: 'build', kind: 'command', status: 'in_progress',
    data: { command, output: output + '\nProgress ' + progress, exitCode: null },
  });
  updateCommand(1);
  store.addEvent(live.runId, { kind: 'file_change', data: { changes: [{ kind: 'add', path: filePath }] } });

  const page = await browser.newPage({ viewport: { width: 1000, height: 720 } });
  page.setDefaultTimeout(5000);
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const call = params => {
    // Stdio JSON drops unset optional arguments on the way to the MCP server.
    const wireParams = JSON.parse(JSON.stringify(params));
    if (wireParams.name === 'app_get_state') wireParams.arguments.wait_ms = 0;
    return dispatch(store, 'tools/call', wireParams);
  };
  await page.exposeFunction('fixtureTool', params => {
    if (params.name === 'app_kill_run') {
      const run = store.finishRun(params.arguments.run_id, { status: 'killed', error: 'Stopped' });
      return { content: [], structuredContent: { killed: !!run, run } };
    }
    return call(params);
  });
  await page.addInitScript(installHost, { capabilities, initiallyHidden });
  const origin = 'https://monitor.test';
  await page.route('**/*', route => {
    switch (route.request().url()) {
      case origin + '/panel':
        return route.fulfill({ contentType: 'text/html; charset=utf-8', path: path.join(__dirname, '../../dist/ui.html') });
      case origin + '/':
        return route.fulfill({ contentType: 'text/html', body: '<style>iframe{position:fixed;inset:0;border:0;width:100%;height:100%}</style><iframe name="monitor" src="/panel"></iframe>' });
      default:
        return route.abort();
    }
  });
  await page.goto(origin);
  const panel = page.frame('monitor');
  if (initiallyHidden) await panel.locator('#conn-state').filter({ hasText: '已连接' }).waitFor();
  else await panel.locator('#run-title').filter({ hasText: thread.conversationTitle || live.title }).waitFor();

  async function nextPoll() {
    await page.waitForFunction(id => window.held.some(p => p.params.arguments.selected_run_id === id), live.runId);
    return page.evaluate(id => window.held.splice(window.held.findIndex(p => p.params.arguments.selected_run_id === id), 1)[0], live.runId);
  }
  async function deliver(poll, result = poll.result) {
    await page.evaluate(({ id, result }) => window.reply(id, result), { id: poll.id, result });
    await panel.waitForFunction(id => window.delivered.has(id), poll.id);
  }
  return { page, panel, live, first, previous, store, updateCommand, nextPoll, deliver, call };
}

module.exports = { openMonitor, filePath, command, output };
