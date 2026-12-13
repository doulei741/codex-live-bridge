#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const testDir = path.join(root, 'test');
const nameFilters = process.argv.slice(2).filter(arg => arg.startsWith('--test-name-pattern='));
const browserTests = ['browser/monitor.cjs', 'browser.test.js'];
const files = (process.argv.includes('--browser') ? browserTests
  : fs.readdirSync(testDir).filter(name => name.endsWith('.test.js') && !browserTests.includes(name)).sort())
  .map(name => path.join(testDir, name));
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-suite-'));
const dir = name => {
  const location = path.join(sandbox, name);
  fs.mkdirSync(location);
  return location;
};
const home = dir('home');
const temp = dir('tmp');
const env = {
  ...process.env, HOME: home, USERPROFILE: home, TMP: temp, TEMP: temp, TMPDIR: temp,
  CODEX_HOME: dir('codex-home'), CODEX_BRIDGE_DATA_DIR: dir('data'), CODEX_CLI_PATH: '', CODEX_BRIDGE_TRANSPORT: '',
  LOCALAPPDATA: dir('local'), APPDATA: dir('roaming'), XDG_CONFIG_HOME: dir('config'),
  XDG_CACHE_HOME: dir('cache'), max_effort: '', CODEX_BRIDGE_UI_HTML: '',
};
// A developer's installed Playwright browser is read-only. Chromium creates a
// fresh profile under the isolated temp directory for each launch.
if (process.argv.includes('--browser') && !env.BROWSER_EXECUTABLE) {
  const { chromium } = await import('playwright-core');
  if (fs.existsSync(chromium.executablePath())) env.BROWSER_EXECUTABLE = chromium.executablePath();
}
try {
  const result = spawnSync(process.execPath, ['--test', ...nameFilters, ...files], {
    cwd: dir('workspace'), env, stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  if (process.argv.includes('--keep-sandbox')) console.log('Retained suite directory:', sandbox);
  else fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
