#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import storeModule from '../src/run-store.js';
import fixture from '../test/helpers/stdio.cjs';

const script = fileURLToPath(import.meta.url);
const root = path.dirname(path.dirname(script));
const { RunStore } = storeModule;

function retainedHeap(mode) {
  global.gc();
  const before = process.memoryUsage().heapUsed;
  const store = new RunStore(mode === 'tiered' ? { dataDir: process.cwd() } : {});
  for (let i = 0; i < 50; i++) {
    const { runId } = store.createRun({ title: 'Run ' + i, cwd: process.cwd(), mode: 'exec',
      model: 'fixture', reasoningEffort: 'medium', sandbox: 'read-only', prompt: 'Benchmark ' + i });
    // 198 commands plus the start and finish records. Materialize independent
    // 1 KiB strings so the benchmark measures retained output payloads.
    for (let j = 0; j < 198; j++) {
      const bytes = Buffer.alloc(1024, 65 + j % 26);
      bytes.writeUInt32BE(i * 198 + j);
      store.addEvent(runId, { itemId: 'cmd-' + j, kind: 'command', status: 'completed',
        data: { command: 'fixture', output: bytes.toString('latin1'), exitCode: 0 } });
    }
    store.finishRun(runId, { status: 'completed', exitCode: 0 });
  }
  global.gc();
  const delta = process.memoryUsage().heapUsed - before;
  assert.equal(store.listRuns().reduce((count, run) => count + run.eventCount, 0), 10_000);
  store.close();
  return delta;
}

async function benchmark(dir) {
  const env = { ...process.env, CODEX_HOME: path.join(dir, 'codex'), TMPDIR: dir, TMP: dir, TEMP: dir };
  const bytes = fs.statSync(path.join(root, 'dist', 'ui.html')).size;
  console.log('dist/ui.html     %s KiB (%d bytes)', (bytes / 1024).toFixed(2), bytes);
  const memory = {};
  for (const mode of ['all-hot', 'tiered']) {
    memory[mode] = Number(execFileSync(process.execPath, ['--expose-gc', script, '--heap-worker', mode],
      { cwd: dir, env, encoding: 'utf8' }));
    console.log('50 × 200 events  %s MiB retained (%s)', (memory[mode] / 1048576).toFixed(2), mode);
  }
  console.log('Heap reduction   %s%%', ((1 - memory.tiered / memory['all-hot']) * 100).toFixed(1));
  const client = fixture.startMcpClient(dir, fixture.createFakeCodexFixture(dir));
  try {
    const { latencies, activeSamples } = await fixture.measureStream(client, dir);
    assert.equal(latencies.length, 32);
    assert.ok(activeSamples > 0);
    console.log('JSONL → MCP      p50 %s ms · p95 %s ms · max %s ms (32 samples, stdio)',
      ...[15, 30, 31].map(i => latencies[i].toFixed(2)));
  } finally {
    await client.close();
  }
}

if (process.argv[2] === '--heap-worker') {
  process.stdout.write(String(retainedHeap(process.argv[3])));
} else {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-bench-'));
  try { await benchmark(dir); }
  finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); }
}
