#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { withWriteLock } from '../src/settings-store.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const name = 'codex-bridge';

function filesIn(dir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const relative = path.join(prefix, entry.name);
    if (entry.isDirectory()) return filesIn(path.join(dir, entry.name), relative);
    if (!entry.isFile()) throw new Error(`Unsupported packaged file: ${relative}`);
    return [relative];
  });
}

function run() {
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error('Node.js 20 or later is required.');
  const { values } = parseArgs({ options: {
    target: { type: 'string' }, build: { type: 'boolean' },
    'no-build': { type: 'boolean' }, uninstall: { type: 'boolean' },
  } });
  if ((values.build && values['no-build']) || (values.uninstall && (values.build || values['no-build']))) {
    throw new Error('Choose one of --build, --no-build or --uninstall.');
  }
  const target = path.resolve(values.target ?? path.join(os.homedir(), '.gemini', 'config', 'plugins', name));
  const inside = (parent, child) => {
    const relative = path.relative(parent, child);
    return !relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
  };
  if (target === path.parse(target).root || inside(target, root)
    || ['src', 'plugin', 'dist'].some(dir => inside(path.join(root, dir), target))) {
    throw new Error('Choose a dedicated plugin directory.');
  }
  const parent = path.dirname(target);
  if (values.uninstall && !fs.existsSync(parent)) {
    console.log(`No installed ${name} at ${target}`);
    return;
  }
  fs.mkdirSync(parent, { recursive: true });
  withWriteLock(path.join(parent, '.' + path.basename(target) + '-install'), () => update(target, values),
    'Another installer is updating this target. Please retry.');
}

function update(target, values) {
  const targetStat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (targetStat && !targetStat.isDirectory()) throw new Error('The install target must be a directory.');
  const manifest = path.join(target, 'plugin.json');
  const installed = fs.lstatSync(manifest, { throwIfNoEntry: false });
  if (installed && (!installed.isFile() || JSON.parse(fs.readFileSync(manifest, 'utf8')).name !== name)) {
    throw new Error(`Target contains a different plugin: ${target}`);
  }
  if (values.uninstall && !installed) {
    console.log(`No installed ${name} at ${target}`);
    return;
  }

  const bundle = path.join(root, 'dist', 'ui.html');
  if (!values.uninstall) {
    const hasBuilder = fs.existsSync(path.join(root, 'node_modules', 'esbuild', 'package.json'));
    if (!values['no-build'] && (values.build || hasBuilder)) {
      if (!hasBuilder) throw new Error('Rebuilding requires dev dependencies. Run npm ci, then retry --build.');
      execFileSync(process.execPath, [path.join(root, 'scripts', 'build.mjs')], { cwd: root, stdio: 'inherit' });
    } else if (!fs.existsSync(bundle)) {
      throw new Error('Missing dist/ui.html. Run npm ci and npm run build in the checkout.');
    } else {
      console.log('Using prebuilt dist/ui.html');
    }
  }

  // The checkout defines the install inventory. Never recurse into the target.
  const inventory = new Map(filesIn(path.join(root, 'plugin')).map(file => [file, path.join(root, 'plugin', file)]));
  for (const file of filesIn(path.join(root, 'src'))) {
    inventory.set(path.join('src', file), path.join(root, 'src', file));
  }
  inventory.set(path.join('dist', 'ui.html'), bundle);
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.txt']) inventory.set(file, path.join(root, file));
  const dirs = new Set([target]);
  const changes = [];
  for (const [relative, source] of inventory) {
    const dest = path.join(target, relative);
    for (let parent = path.dirname(dest); parent !== target; parent = path.dirname(parent)) {
      const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw new Error(`Unexpected directory or link: ${parent}`);
      dirs.add(parent);
    }
    const existing = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (existing && (!installed || !existing.isFile())) throw new Error(`File conflict in target: ${dest}`);
    if (values.uninstall ? existing : !existing || !fs.readFileSync(source).equals(fs.readFileSync(dest))) {
      changes.push({ source, relative, dest, existing });
    }
  }

  let archive;
  function archiveFile(file, relative) {
    if (!archive) {
      const parent = path.join(path.dirname(target), '.codex-bridge-backups');
      fs.mkdirSync(parent, { recursive: true });
      archive = fs.mkdtempSync(path.join(parent, 'release-'));
      console.log(`Recovery copy: ${archive}`);
    }
    const saved = path.join(archive, relative);
    fs.mkdirSync(path.dirname(saved), { recursive: true });
    fs.renameSync(file, saved);
    return saved;
  }

  const applied = [];
  try {
    for (const change of changes) {
      const { source, relative, dest, existing } = change;
      const saved = existing ? archiveFile(dest, relative) : null;
      applied.push({ dest, saved, relative });
      if (!values.uninstall) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
      }
    }
  } catch (error) {
    for (const { dest, saved, relative } of applied.reverse()) {
      if (fs.existsSync(dest)) archiveFile(dest, path.join('incomplete', relative));
      if (saved) fs.renameSync(saved, dest);
    }
    throw error;
  }

  if (values.uninstall) {
    for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
      try { fs.rmdirSync(dir); } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      }
    }
    console.log(`Uninstalled ${name} from ${target}`);
  } else {
    console.log(`Installed ${name} at ${target}\nOpen Antigravity's plugin settings, enable Codex Live Bridge, then ask Gemini to open Codex Live.`);
  }
}

try { run(); } catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
