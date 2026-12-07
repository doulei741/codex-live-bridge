'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const SERVER_PATH = path.resolve(__dirname, '../../src/mcp-server.js');

function createFakeCodexFixture(dir) {
  const fixturePath = path.join(dir, 'fake-codex.js');
  fs.writeFileSync(fixturePath, `
'use strict';
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { prompt += chunk; });
process.stdin.on('end', () => {
  const mode = prompt.includes('HANG_FOREVER') ? 'hang'
    : prompt.includes('FAIL_NOW') ? 'fail'
    : 'ok';

  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr-test-001' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'item.started',
    item: { id: 'cmd_1', type: 'command_execution', command: 'echo hello', aggregated_output: '', exit_code: null, status: 'in_progress' }
  }) + '\\n');

  if (mode === 'hang') {
    setInterval(() => {}, 10000);
    return;
  }

  if (prompt === 'measure stream') {
    let seq = 0;
    const interval = setInterval(() => {
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: {
        id: 'sample-' + seq++, type: 'agent_message', text: String(process.hrtime.bigint())
      } }) + '\\n');
      if (seq === 32) {
        clearInterval(interval);
        process.exitCode = 0;
      }
    }, 25);
    return;
  }

  setTimeout(() => {
    process.stdout.write(JSON.stringify({
      type: 'item.completed',
      item: { id: 'cmd_1', type: 'command_execution', command: 'echo hello', aggregated_output: 'hello\\n', exit_code: 0, status: 'completed' }
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'item.completed',
      item: { id: 'fc_1', type: 'file_change', changes: [{ path: 'src/demo.js', kind: 'add' }], status: 'completed' }
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'item.completed',
      item: { id: 'msg_1', type: 'agent_message', text: mode === 'fail' ? 'Failed deliberately' : 'Task finished cleanly.' }
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 42 }
    }) + '\\n');
    process.exit(mode === 'fail' ? 2 : 0);
  }, 120);
});
`, 'utf8');
  return fixturePath;
}

function startMcpClient(tmpDir, fakeCodexPath, serverPath = SERVER_PATH) {
  const dataDir = path.join(tmpDir, 'data');
  const child = spawn(process.execPath, [serverPath, '--data-dir', dataDir], {
    cwd: tmpDir,
    env: {
      ...process.env,
      CODEX_CLI_PATH: fakeCodexPath,
      CODEX_HOME: path.join(tmpDir, 'isolated-codex-home'),
      TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir, max_effort: '',
      NODE_PATH: '', CODEX_BRIDGE_UI_HTML: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    const waiter = pending.get(msg.id);
    if (waiter) {
      pending.delete(msg.id);
      waiter(msg);
    }
  });

  function rpc(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout for ${method}`));
      }, 10_000);
      pending.set(id, msg => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async function close() {
    rl.close();
    child.stdin.end();
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      const deadline = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve();
      }, 2000);
      deadline.unref();
      child.once('close', () => { clearTimeout(deadline); resolve(); });
    });
  }

  return { rpc, close };
}

async function measureStream(client, dir) {
  const start = await client.rpc('tools/call', { name: 'codex_start', arguments: { prompt: 'measure stream', cwd: dir } });
  const id = start.result.structuredContent.activeRunId;
  let cursor = 0;
  let activeSamples = 0;
  const latencies = [];
  while (true) {
    const result = await client.rpc('tools/call', {
      name: 'app_get_state', arguments: { selected_run_id: id, after_seq: cursor, wait_ms: 2000 },
    });
    const received = process.hrtime.bigint();
    const state = result.result.structuredContent;
    for (const event of state.events.filter(e => e.itemId?.startsWith('sample-'))) {
      if (state.selectedRun.status === 'running') activeSamples++;
      latencies.push(Number(received - BigInt(event.data.text)) / 1e6);
    }
    cursor = state.nextSeq;
    if (state.selectedRun.status !== 'running') break;
  }
  latencies.sort((a, b) => a - b);
  return { latencies, activeSamples };
}

module.exports = { createFakeCodexFixture, startMcpClient, measureStream };
