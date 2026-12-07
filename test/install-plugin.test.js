'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function checkout() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-install-'));
  const root = path.join(base, 'fresh checkout');
  const home = path.join(base, 'home');
  fs.mkdirSync(root);
  fs.mkdirSync(home);
  for (const entry of ['src', 'plugin', 'scripts', 'dist', 'install.sh', 'install.ps1', 'LICENSE', 'THIRD_PARTY_NOTICES.txt']) {
    fs.cpSync(path.join(__dirname, '..', entry), path.join(root, entry), { recursive: true });
  }
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'),
    CODEX_BRIDGE_DATA_DIR: path.join(base, 'data') };
  const execute = (exe, args, input) => spawnSync(exe, args, { cwd: root, env, input, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const installer = path.join(root, 'scripts', 'install-plugin.mjs');
  return { base, root, home, execute, install: (...args) => execute(process.execPath, [installer, ...args]) };
}

test('fresh checkout installs the prebuilt standalone plugin through the native wrapper', () => {
  const { root, home, execute, install } = checkout();
  const target = path.join(home, '.gemini', 'config', 'plugins', 'codex-bridge');
  const result = process.platform === 'win32'
    ? execute('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'install.ps1'])
    : execute('sh', ['install.sh']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /prebuilt dist\/ui.html/);
  assert.match(result.stdout, /Antigravity/);
  assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(target, 'node_modules')), false);
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.txt']) {
    assert.deepEqual(fs.readFileSync(path.join(target, file)), fs.readFileSync(path.join(root, file)));
  }
  assert.deepEqual(fs.readFileSync(path.join(target, 'dist', 'ui.html')), fs.readFileSync(path.join(root, 'dist', 'ui.html')));
  const server = path.join(target, 'src', 'mcp-server.js');
  const handshake = execute(process.execPath, [server], JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'offline-test', version: '1' } } }) + '\n');
  assert.equal(handshake.status, 0, handshake.stderr);
  assert.equal(JSON.parse(handshake.stdout).result.serverInfo.name, 'codex-bridge');
  assert.equal(install('--no-build').status, 0);
  const forced = install('--build');
  assert.notEqual(forced.status, 0);
  assert.match(forced.stderr, /npm ci/);
  const removed = install('--uninstall');
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(fs.existsSync(target), false);
  assert.ok(fs.existsSync(path.join(removed.stdout.match(/Recovery copy: (.+)/)[1], 'plugin.json')));
});

test('custom target preserves unrelated files and keeps recoverable copies across upgrades', () => {
  const { base, install } = checkout();
  const target = path.join(base, 'custom target');
  fs.mkdirSync(target);
  const notes = path.join(target, 'notes.txt');
  fs.writeFileSync(notes, 'unrelated');
  assert.equal(install('--target', target, '--no-build').status, 0);
  const pluginFile = path.join(target, 'src', 'usage.js');
  fs.appendFileSync(pluginFile, '\n// local customization\n');
  const upgraded = install('--target', target);
  assert.equal(upgraded.status, 0, upgraded.stderr);
  const archive = upgraded.stdout.match(/Recovery copy: (.+)/)[1];
  assert.match(fs.readFileSync(path.join(archive, 'src', 'usage.js'), 'utf8'), /local customization/);
  assert.doesNotMatch(fs.readFileSync(pluginFile, 'utf8'), /local customization/);
  assert.equal(install('--target', target, '--uninstall').status, 0);
  assert.deepEqual(fs.readdirSync(target), ['notes.txt']);
  assert.equal(fs.readFileSync(notes, 'utf8'), 'unrelated');
});
