'use strict';

const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { parseCodexLine, systemLog, truncateText, TEXT_LIMIT } = require('./event-parser');
const { EFFORTS, SERVICE_TIERS, normalizeServiceTier, fileStamp, readAvailableModels } = require('./settings-store');

const activeRuns = new Map();

function binaryStat(file) {
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat?.isFile() ? stat : null;
  } catch { return null; }
}

function resolveCodexBinary(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  const override = env.CODEX_CLI_PATH;
  if (override && binaryStat(override)) {
    if (platform !== 'win32' && path.posix.isAbsolute(override)) return path.posix.normalize(override);
    return path.resolve(override);
  }
  if (platform !== 'win32') {
    const homePath = path.posix.isAbsolute(homeDir) ? path.posix : path;
    const local = homePath.join(homeDir, '.local', 'bin', 'codex');
    const candidates = platform === 'darwin'
      ? ['/Applications/Codex.app/Contents/Resources/codex', homePath.join(homeDir, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'),
        '/opt/homebrew/bin/codex', '/usr/local/bin/codex', local]
      : ['/usr/lib/chatgpt/resources/codex', '/usr/local/bin/codex', '/usr/bin/codex', local,
        homePath.join(homeDir, '.npm-global', 'bin', 'codex')];
    return candidates.find(file => {
      if (!binaryStat(file)) return false;
      try {
        fs.accessSync(file, fs.constants.X_OK);
        return true;
      } catch { return false; }
    }) || 'codex';
  }
  if (env.LOCALAPPDATA) {
    const bin = path.join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    let folders;
    try { folders = fs.readdirSync(bin, { withFileTypes: true }); } catch { return 'codex.exe'; }
    let latest;
    for (const folder of folders) {
      if (!folder.isDirectory()) continue;
      const candidate = path.join(bin, folder.name, 'codex.exe');
      const stat = binaryStat(candidate);
      if (stat && (!latest || stat.mtimeMs > latest.mtimeMs)) {
        latest = { candidate, mtimeMs: stat.mtimeMs };
      }
    }
    if (latest) return latest.candidate;
  }
  return 'codex.exe';
}

function clampReasoningEffort(effort, fallback = 'medium') {
  if (effort === 'extra_high') return 'xhigh';
  return EFFORTS.includes(effort) ? effort : fallback;
}

function selectedTier(value) {
  return value === 'auto' ? undefined : normalizeServiceTier(value);
}

// A sparse effort catalog may require the lowest supported effort. For speed
// the selected tier is always an upper bound, even without a plugin cap.
function alignToModel(choice, supported, levels, ceiling) {
  if (!supported?.length || supported.includes(choice)) return choice;
  const eligible = levels.filter(level => supported.includes(level));
  const below = eligible.filter(level => levels.indexOf(level) <= levels.indexOf(choice)).at(-1);
  if (below) return below;
  const lowest = eligible[0];
  if (ceiling && lowest && levels.indexOf(lowest) > levels.indexOf(ceiling)) return null;
  return lowest || choice;
}

function resolveExecutionConfig({
  requestedModel, requestedEffort, requestedServiceTier, mode = 'exec', env = process.env,
  settings = {}, localConfig = {}, availableModels = [],
} = {}) {
  const explicitModel = requestedModel?.trim();
  const explicitEffort = clampReasoningEffort(requestedEffort, null);
  const envEffort = clampReasoningEffort(env.max_effort, null);
  const pluginModel = settings.model !== 'auto' && settings.model;
  const pluginEffort = clampReasoningEffort(settings.reasoningEffort, null);
  const explicitTier = selectedTier(requestedServiceTier);
  const pluginTier = selectedTier(settings.serviceTier);
  const localTier = selectedTier(localConfig.serviceTier);
  const policy = settings.policyMode || 'enforce';

  let model = localConfig.model || 'gpt-6.2-sol';
  let modelSource = localConfig.model ? 'local_config' : 'builtin';
  if (explicitModel && explicitModel !== 'auto') {
    model = explicitModel;
    modelSource = 'explicit';
  }
  if (pluginModel && (policy !== 'default' || modelSource !== 'explicit')) {
    model = pluginModel;
    modelSource = policy === 'default' ? 'plugin_default' : 'plugin_enforce';
  }

  let reasoningEffort = explicitEffort || envEffort || localConfig.reasoningEffort || (mode === 'review' ? 'high' : 'medium');
  let effortSource = explicitEffort ? 'explicit' : envEffort ? 'env' : localConfig.reasoningEffort ? 'local_config' : 'mode_default';
  if (pluginEffort) {
    if (policy === 'enforce' || (policy === 'default' && !explicitEffort)) {
      reasoningEffort = pluginEffort;
      effortSource = policy === 'enforce' ? 'plugin_enforce' : 'plugin_default';
    } else if (policy === 'cap' && EFFORTS.indexOf(reasoningEffort) > EFFORTS.indexOf(pluginEffort)) {
      reasoningEffort = pluginEffort;
      effortSource = 'plugin_cap';
    }
  }
  let serviceTier = explicitTier || localTier || 'default';
  let serviceTierSource = explicitTier ? 'explicit' : localTier ? 'local_config' : 'builtin';
  if (pluginTier) {
    if (policy === 'enforce' || (policy === 'default' && !explicitTier)) {
      serviceTier = pluginTier;
      serviceTierSource = policy === 'enforce' ? 'plugin_enforce' : 'plugin_default';
    } else if (policy === 'cap' && SERVICE_TIERS.indexOf(serviceTier) > SERVICE_TIERS.indexOf(pluginTier)) {
      serviceTier = pluginTier;
      serviceTierSource = 'plugin_cap';
    }
  }
  const configSource = {
    modelSource, effortSource, serviceTierSource,
    ...(requestedModel !== undefined && { requestedModel }),
    ...(requestedEffort !== undefined && { requestedEffort }),
    ...(requestedServiceTier !== undefined && { requestedServiceTier }),
  };
  const catalogModel = availableModels.find(entry => entry.slug === model);
  const effort = alignToModel(reasoningEffort, catalogModel?.efforts, EFFORTS, policy === 'cap' && pluginEffort);
  const tier = alignToModel(serviceTier, catalogModel?.serviceTiers, SERVICE_TIERS, serviceTier);
  if (effort && effort !== reasoningEffort) configSource.capabilityClampedFrom = reasoningEffort;
  if (tier && tier !== serviceTier) configSource.serviceTierClampedFrom = serviceTier;
  const result = { model, reasoningEffort: effort || reasoningEffort, serviceTier: tier || serviceTier, configSource };
  if (!effort) {
    result.configError = `${model} has no supported reasoning effort at or below ${pluginEffort}`;
  } else if (!tier) {
    result.configError = `${model} has no supported service tier at or below ${serviceTier}`;
    result.configErrorCode = 'UNSUPPORTED_SERVICE_TIER';
  }
  return result;
}

// Ignore text inside arrays, inline tables and multiline strings. The first table
// header ends the root table, even if a profile below it repeats these settings.
function* rootConfigLines(source) {
  let quote = '';
  let depth = 0;
  for (const line of source.split(/\r?\n/)) {
    if (!quote && depth === 0) {
      if (line.trimStart().startsWith('[')) return;
      yield line;
    }
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (quote) {
        if (quote[0] === '"' && char === '\\') i++;
        else if (line.startsWith(quote, i)) {
          i += quote.length - 1;
          if (quote.length === 3) while (line[i + 1] === char) i++;
          quote = '';
        }
      } else if (char === '#') break;
      else if (char === '"' || char === "'") {
        quote = line.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
        i += quote.length - 1;
      } else if (char === '[' || char === '{') depth++;
      else if (char === ']' || char === '}') depth = Math.max(0, depth - 1);
    }
    if (quote.length === 1) quote = ''; // Recover after a malformed scalar.
  }
}

function readLocalCodexConfig(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), cache) {
  const config = {};
  const file = path.join(codexHome, 'config.toml');
  let source, stamp;
  try {
    if (cache) {
      stamp = fileStamp(file);
      if (!stamp) return config;
      if (cache.file === file && cache.stamp === stamp) return { ...cache.config };
    }
    source = fs.readFileSync(file, 'utf8');
  } catch {
    return config;
  }
  const setting = /^\s*(["']?)(model|model_reasoning_effort|service_tier)\1\s*=\s*("(?:\\.|[^"\\])*"|'[^']*')\s*(?:#.*)?$/;
  for (const line of rootConfigLines(source)) {
    const match = setting.exec(line);
    if (!match) continue;
    const [, , key, raw] = match;
    try {
      // Basic strings use JSON escapes plus TOML's eight-digit Unicode escape.
      const value = raw[0] === "'" ? raw.slice(1, -1) : JSON.parse(raw.replace(
        /\\U([\da-fA-F]{8})|\\./g,
        (escape, hex) => hex ? JSON.stringify(String.fromCodePoint(parseInt(hex, 16))).slice(1, -1) : escape,
      ));
      if (key === 'model' && value.trim() && !/[\x00-\x1f\x7f]/.test(value)) config.model = value.trim();
      if (key === 'model_reasoning_effort' && clampReasoningEffort(value, null)) {
        config.reasoningEffort = clampReasoningEffort(value);
      }
      if (key === 'service_tier') {
        const tier = normalizeServiceTier(value);
        if (tier && tier !== 'auto') config.serviceTier = tier;
      }
    } catch {
      // A malformed scalar cannot supply a default for this field.
    }
  }
  if (cache) Object.assign(cache, { file, stamp, config: { ...config } });
  return config;
}

function isValidResumeThreadId(value) {
  return typeof value === 'string' && Boolean(value.trim()) && !value.trim().startsWith('-')
    && !/[\x00-\x1f\x7f]/.test(value);
}

function lineBuffer(stream, onLine) {
  const decoder = new StringDecoder('utf8');
  let buffered = '';
  const consume = text => {
    const combined = buffered + text;
    let start = 0;
    for (let end = combined.indexOf('\n'); end !== -1; end = combined.indexOf('\n', start)) {
      onLine(combined.slice(start, end).replace(/\r$/, ''));
      start = end + 1;
    }
    buffered = combined.slice(start);
  };
  const onData = chunk => consume(decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  stream.on('data', onData);
  return () => {
    stream.removeListener('data', onData);
    consume(decoder.end());
    if (buffered) onLine(buffered.replace(/\r$/, ''));
    buffered = '';
  };
}

function terminateChild(child, platform = process.platform) {
  const killChild = signal => {
    try {
      child.kill(signal);
    } catch {
      // The process may have exited while the kill was in flight.
    }
  };
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0) {
    killChild('SIGTERM');
  } else if (platform === 'win32') {
    if (child.exitCode != null || child.signalCode != null) return;
    // Let taskkill walk the tree while the parent PID is still present.
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'],
      { timeout: 3_000, windowsHide: true }, () => killChild());
  } else {
    // An exited leader can still have descendants holding the stdio pipes.
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      killChild('SIGTERM');
      return;
    }
    // The group may still contain a grandchild after its leader exits.
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Group already exited. */ }
    }, 1500);
    timer.unref();
  }
}

function deriveTitle(prompt, mode) {
  const firstLine = String(prompt || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);
  if (!firstLine) return mode === 'review' ? 'Codex review' : 'Codex run';
  return firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine;
}

function startCodexRun({
  runStore, prompt, cwd = process.cwd(), title, mode = 'exec',
  model, reasoningEffort, serviceTier, sandbox, resumeThreadId, conversationId, conversationTitle,
  ephemeral = false, skipGitRepoCheck = true, timeoutMs,
  spawnImpl = spawn, codexBinOverride, settings, localConfig, availableModels,
}) {
  mode = mode === 'review' ? 'review' : 'exec';
  if (resumeThreadId !== undefined && !isValidResumeThreadId(resumeThreadId)) {
    throw new TypeError('Invalid resume_thread_id');
  }
  const resumedFromThreadId = resumeThreadId?.trim() || null;
  const resolved = resolveExecutionConfig({
    requestedModel: model, requestedEffort: reasoningEffort, requestedServiceTier: serviceTier, mode, settings,
    localConfig: localConfig ?? readLocalCodexConfig(), availableModels: availableModels ?? readAvailableModels(),
  });
  if (resolved.configError) {
    throw Object.assign(new TypeError(resolved.configError), { code: resolved.configErrorCode || 'UNSUPPORTED_EFFORT' });
  }
  ({ model, reasoningEffort, serviceTier } = resolved);
  sandbox = mode === 'review' || sandbox === 'read-only' ? 'read-only' : 'workspace-write';
  timeoutMs = Number.isFinite(timeoutMs) ? Math.max(5_000, Math.min(1_800_000, timeoutMs)) : 600_000;
  cwd = path.resolve(cwd);
  const run = runStore.createRun({
    prompt, cwd, title: title?.trim() || deriveTitle(prompt, mode),
    mode, model, reasoningEffort, serviceTier, configSource: resolved.configSource, sandbox, resumedFromThreadId,
    conversationId, conversationTitle,
  });
  const { runId } = run;
  let child;
  let outDir;
  let outFile;
  let timer;
  let settled = false;
  let flushStdout;
  let flushStderr;
  let stderr = '';
  let stderrLength = 0;
  let stderrLines = 0;
  let reportedError = null;

  function cleanup() {
    if (!outDir) return;
    try {
      try {
        fs.unlinkSync(outFile);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      fs.rmdirSync(outDir);
      outDir = undefined;
    } catch (error) {
      if (error.code !== 'ENOENT') process.stderr.write(`Could not clean Codex output: ${error.message}\n`);
    }
  }

  function finish(status, exitCode, error) {
    if (settled) return false;
    settled = true;
    clearTimeout(timer);
    activeRuns.delete(runId);
    flushStdout?.();
    flushStderr?.();
    let { finalOutput } = runStore.getRun(runId);
    if (!finalOutput && outFile) {
      try {
        finalOutput = truncateText(fs.readFileSync(outFile, 'utf8'));
      } catch (readError) {
        if (readError.code !== 'ENOENT') process.stderr.write(`Could not read Codex output: ${readError.message}\n`);
      }
    }
    runStore.finishRun(runId, {
      status, exitCode, finalOutput, stderr: truncateText(stderr, TEXT_LIMIT, stderrLength),
      error: status === 'failed' ? reportedError || error : error,
    });
    return true;
  }

  function stop(status, error) {
    if (!finish(status, null, error)) return false;
    terminateChild(child);
    return true;
  }

  try {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-out-'));
    outFile = path.join(outDir, 'last-message.txt');
    const args = resumedFromThreadId ? ['exec', 'resume'] : ['exec'];
    args.push('--json', '--model', model);
    if (!resumedFromThreadId) args.push('--sandbox', sandbox, '-C', cwd);
    args.push('-c', `model_reasoning_effort="${reasoningEffort}"`, '-c', `service_tier="${serviceTier}"`);
    if (resumedFromThreadId) args.push('-c', `sandbox_mode="${sandbox}"`);
    args.push('-o', outFile);
    if (skipGitRepoCheck !== false) args.push('--skip-git-repo-check');
    if (ephemeral) args.push('--ephemeral');
    if (resumedFromThreadId) args.push(resumedFromThreadId);
    args.push('-');
    const binary = codexBinOverride || resolveCodexBinary();
    // A JS override is launched with Node so fixtures also work without a shebang on Windows.
    const options = { cwd, windowsHide: true, detached: process.platform !== 'win32' };
    child = /\.[cm]?js$/i.test(binary)
      ? spawnImpl(process.execPath, [path.resolve(binary), ...args], options)
      : spawnImpl(binary, args, options);
  } catch (error) {
    finish('failed', null, error.message);
    cleanup();
    return runStore.getRun(runId) || run;
  }

  flushStdout = lineBuffer(child.stdout, line => {
    const events = parseCodexLine(line);
    if (events[0]?.data.level === 'error' && !events[0].itemId) reportedError = events[0].data.text;
    for (const event of events) runStore.addEvent(runId, event);
  });
  flushStderr = lineBuffer(child.stderr, line => {
    const text = stderrLines++ > 0 ? `\n${line}` : line;
    stderrLength += text.length;
    stderr += text.slice(0, TEXT_LIMIT - stderr.length);
    if (line.trim()) runStore.addEvent(runId, systemLog(line));
  });
  child.on('error', error => {
    if (finish('failed', null, error.message)) cleanup();
  });
  child.once('close', (code, signal) => {
    const status = code === 0 ? 'completed' : 'failed';
    const error = code === 0 ? null : signal ? `Codex exited on ${signal}` : `Codex exited with code ${code}`;
    finish(status, code, error);
    cleanup();
  });
  activeRuns.set(runId, () => stop('killed', 'Run was stopped'));
  timer = setTimeout(() => stop('timed_out', `Run timed out after ${timeoutMs} ms`), timeoutMs);
  timer.unref();
  // A child that exits before consuming stdin can emit EPIPE before its close event.
  child.stdin.on('error', () => {});
  child.stdin.end(prompt, 'utf8');
  return runStore.getRun(runId) || run;
}

function killRun(runId) {
  return activeRuns.get(runId)?.() ?? false;
}

module.exports = {
  resolveCodexBinary, clampReasoningEffort, readLocalCodexConfig, resolveExecutionConfig, isValidResumeThreadId, startCodexRun, killRun, terminateChild,
};
