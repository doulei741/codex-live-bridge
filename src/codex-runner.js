'use strict';

const { execFile, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { parseCodexLine, systemLog, truncateText, TEXT_LIMIT } = require('./event-parser');
const { EFFORTS, SERVICE_TIERS, normalizeServiceTier, fileStamp, readAvailableModels, withWriteLock } = require('./settings-store');
const { computeContextTelemetry, reconcileRolloutContext } = require('./usage');
const { readThreadRolloutContext, writerIsActive } = require('./external-session-watcher');
const { createAppServerTurn, createAccountChannel } = require('./app-server-turn');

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
  settings = {}, fieldScopes, localConfig = {}, availableModels = [],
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
  if (fieldScopes) {
    // A child can change the policy while inheriting the values it applies.
    if (modelSource.startsWith('plugin_')) configSource.modelScope = fieldScopes.model;
    if (effortSource.startsWith('plugin_')) configSource.effortScope = fieldScopes.reasoningEffort;
    if (serviceTierSource.startsWith('plugin_')) configSource.serviceTierScope = fieldScopes.serviceTier;
    const applied = [configSource.modelScope, configSource.effortScope, configSource.serviceTierScope];
    if (applied.some(Boolean)) {
      applied.push(fieldScopes.policyMode);
      configSource.settingsScope = ['conversation', 'workspace', 'global'].find(scope => applied.includes(scope));
    }
  }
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

function checkExecutionConfig(resolved) {
  if (resolved.configError) {
    throw Object.assign(new TypeError(resolved.configError), { code: resolved.configErrorCode || 'UNSUPPORTED_EFFORT' });
  }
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

function spawnCodex(binary, args, cwd, codexHome, spawnImpl) {
  const options = { cwd, windowsHide: true, detached: process.platform !== 'win32',
    ...(codexHome && { env: { ...process.env, CODEX_HOME: path.resolve(codexHome) } }) };
  // Launch JS overrides via Node so fixtures work without a shebang on Windows.
  return /\.[cm]?js$/i.test(binary)
    ? spawnImpl(process.execPath, [path.resolve(binary), ...args], options)
    : spawnImpl(binary, args, options);
}

async function fetchAccountRateLimits({ codexBinOverride, codexHome, timeoutMs = 12_000, spawnImpl = spawn } = {}) {
  for (const active of activeRuns.values()) {
    if (active.readRateLimits) return active.readRateLimits(timeoutMs);
  }

  const child = spawnCodex(codexBinOverride || resolveCodexBinary(), ['app-server', '--listen', 'stdio://'],
    process.cwd(), codexHome, spawnImpl);
  const account = createAccountChannel(child.stdin, undefined, () => 2);
  child.stdin.on('error', account.close);
  child.once('error', account.close);
  child.stderr.resume();
  const flush = lineBuffer(child.stdout, line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || account.handle(msg) || msg.method || msg.id !== 1) return;
    if (msg.error || !msg.result) return account.close(new Error(msg.error?.message || 'App-server initialization failed'));
    try { account.initialized(); } catch (error) { account.close(error); }
  });
  child.once('close', () => { flush(); account.close(); });
  try {
    const result = account.read(timeoutMs);
    try { account.initialize(); } catch (error) { account.close(error); }
    return await result;
  } finally {
    child.stdin.end();
    terminateChild(child);
  }
}

// Multiple Gemini windows can share the snapshot directory. Publish the run
// reservation before releasing the per-thread lock so both writers see it.
function admitThreadRun(runStore, threadId, mode, codexHome, create, trigger) {
  if (!threadId) return create();
  function checkAndCreate() {
    runStore.sync();
    const compact = mode === 'compact';
    const exclusive = compact || trigger === 'user';
    if (runStore.hasActiveRunForThread(threadId, exclusive ? undefined : 'compact') ||
        (compact && writerIsActive(codexHome, threadId))) {
      const message = trigger === 'user' ? 'Thread already has a running turn. Refresh and try again.'
        : compact ? 'Thread already has a running turn. Wait for it to finish or stop it before compacting.'
        : 'Context compaction is running. Wait for it to finish before resuming.';
      throw Object.assign(new Error(message), { code: 'THREAD_BUSY' });
    }
    return create();
  }
  if (!runStore.dataDir) return checkAndCreate();
  const key = createHash('sha256').update(threadId).digest('hex');
  return withWriteLock(path.join(runStore.dataDir, 'thread-' + key), checkAndCreate);
}

function startCodexRun({
  runStore, prompt, cwd = process.cwd(), title, mode = 'exec',
  model, reasoningEffort, serviceTier, sandbox, resumeThreadId, conversationId, conversationTitle,
  ephemeral = false, skipGitRepoCheck = true, timeoutMs, transport, trigger = 'gemini',
  spawnImpl = spawn, codexBinOverride, codexHome, settings, fieldScopes, localConfig, availableModels, onRateLimits,
}) {
  mode = mode === 'review' ? 'review' : 'exec';
  if (resumeThreadId !== undefined && !isValidResumeThreadId(resumeThreadId)) {
    throw new TypeError('Invalid resume_thread_id');
  }
  const resumedFromThreadId = resumeThreadId?.trim() || null;
  availableModels ??= readAvailableModels(codexHome);
  const resolved = resolveExecutionConfig({
    requestedModel: model, requestedEffort: reasoningEffort, requestedServiceTier: serviceTier, mode, settings, fieldScopes,
    localConfig: localConfig ?? readLocalCodexConfig(codexHome), availableModels,
  });
  checkExecutionConfig(resolved);
  ({ model, reasoningEffort, serviceTier } = resolved);
  sandbox = mode === 'review' || sandbox === 'read-only' ? 'read-only' : 'workspace-write';
  timeoutMs = Number.isFinite(timeoutMs) ? Math.max(5_000, Math.min(1_800_000, timeoutMs)) : 600_000;
  cwd = path.resolve(cwd);
  const binary = codexBinOverride || resolveCodexBinary();
  const envTransport = process.env.CODEX_BRIDGE_TRANSPORT;
  transport ??= ['app-server', 'exec'].includes(envTransport) ? envTransport : /\.[cm]?js$/i.test(binary) ? 'exec' : 'app-server';
  if (!['app-server', 'exec'].includes(transport)) throw new TypeError('Invalid Codex transport');
  let previousContext;
  const run = admitThreadRun(runStore, resumedFromThreadId, mode, codexHome, () => {
    if (transport === 'app-server' && resumedFromThreadId) {
      previousContext = runStore.findLatestRunByThread(resumedFromThreadId, { persistentOnly: true })?.context;
    }
    return runStore.createRun({
      prompt, cwd, title: title?.trim() || deriveTitle(prompt, mode), trigger,
      mode, model, reasoningEffort, serviceTier, configSource: resolved.configSource, sandbox, resumedFromThreadId,
      conversationId, conversationTitle, availableModels, ephemeral,
    });
  }, trigger);
  const { runId } = run;
  let child;
  let app;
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
    if (app) {
      app.close();
      // Give stdin time to deliver turn/interrupt and let Codex flush its
      // rollout on EOF. Bound shutdown if it does not exit on its own.
      if (child.exitCode == null && child.signalCode == null) {
        const force = setTimeout(() => terminateChild(child), 750);
        force.unref();
        child.once('close', () => clearTimeout(force));
        child.stdin.end();
      }
    }
    let { finalOutput, threadId } = runStore.getRun(runId);
    if (!finalOutput && outFile) {
      try {
        finalOutput = truncateText(fs.readFileSync(outFile, 'utf8'));
      } catch (readError) {
        if (readError.code !== 'ENOENT') process.stderr.write(`Could not read Codex output: ${readError.message}\n`);
      }
    }
    if (threadId && !ephemeral) {
      const context = readThreadRolloutContext(threadId, { codexHome, model, availableModels });
      if (context) runStore.updateRunContext(runId, context);
    }
    runStore.finishRun(runId, {
      status, exitCode, finalOutput, stderr: truncateText(stderr, TEXT_LIMIT, stderrLength),
      error: status === 'failed' ? reportedError || error : error,
    });
    return true;
  }

  function stop(status, error) {
    if (settled) return false;
    try { app?.interrupt(); } catch { /* The child may already have exited. */ }
    if (!finish(status, null, error)) return false;
    if (!app) terminateChild(child);
    return true;
  }

  function execArgs() {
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
    return args;
  }

  try {
    const args = transport === 'exec' ? execArgs() : ['app-server', '--listen', 'stdio://'];
    child = spawnCodex(binary, args, cwd, codexHome, spawnImpl);
    if (transport === 'app-server') app = createAppServerTurn({ runStore, run, stdin: child.stdin, finish, previousContext, onRateLimits });
  } catch (error) {
    finish('failed', null, error.message);
    cleanup();
    return runStore.getRun(runId) || run;
  }

  flushStdout = lineBuffer(child.stdout, line => {
    if (app) {
      if (settled) return;
      try { app.onLine(line); } catch (error) { finish('failed', null, error.message); }
      return;
    }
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
    if (app && !settled) {
      const flush = flushStdout;
      flushStdout = null;
      flush();
    }
    const status = !app && code === 0 ? 'completed' : 'failed';
    const error = app ? `App-server exited before turn/completed (${signal || code})`
      : code === 0 ? null : signal ? `Codex exited on ${signal}` : `Codex exited with code ${code}`;
    finish(status, code, error);
    cleanup();
  });
  activeRuns.set(runId, { app, readRateLimits: app?.readRateLimits, stop: () => stop('killed', 'Run was stopped') });
  timer = setTimeout(() => stop('timed_out', `Run timed out after ${timeoutMs} ms`), timeoutMs);
  timer.unref();
  // A child that exits before consuming stdin can emit EPIPE before its close event.
  child.stdin.on('error', error => { if (app) finish('failed', null, error.message); });
  if (app) {
    try { app.start(); } catch (error) { finish('failed', null, error.message); }
  } else child.stdin.end(prompt, 'utf8');
  return runStore.getRun(runId) || run;
}

function startCodexCompact({
  runStore, threadId, cwd = process.cwd(), title, trigger = 'manual', model, reasoningEffort, serviceTier,
  conversationId, conversationTitle, timeoutMs = 180_000, spawnImpl = spawn, codexBinOverride,
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), settings, fieldScopes, localConfig, availableModels, onRateLimits,
}) {
  if (!isValidResumeThreadId(threadId)) throw new TypeError('Invalid thread_id');
  threadId = threadId.trim();
  availableModels ??= readAvailableModels(codexHome);
  cwd = path.resolve(cwd);
  let latest;
  const { runId } = admitThreadRun(runStore, threadId, 'compact', codexHome, () => {
    latest = runStore.findLatestRunByThread(threadId, { persistentOnly: true });
    if (!latest && runStore.findLatestRunByThread(threadId)?.ephemeral) {
      throw new TypeError('This ephemeral Codex session has no persistent thread');
    }
    // Treat the persisted profile as the request so a scoped lock or cap
    // also applies when the user changes settings between turns.
    const profile = fieldScopes && latest;
    const resolved = resolveExecutionConfig({
      settings, fieldScopes, localConfig: localConfig ?? readLocalCodexConfig(codexHome), availableModels,
      requestedModel: profile?.model || model, requestedEffort: profile?.reasoningEffort || reasoningEffort,
      requestedServiceTier: selectedTier(profile?.serviceTier) || serviceTier,
    });
    if (fieldScopes) {
      checkExecutionConfig(resolved);
      ({ model, reasoningEffort, serviceTier } = resolved);
    } else {
      model = latest?.model || resolved.model;
      reasoningEffort = latest?.reasoningEffort || resolved.reasoningEffort;
      serviceTier = selectedTier(latest?.serviceTier) || resolved.serviceTier;
    }
    return runStore.createRun({
      mode: 'compact', trigger, sandbox: 'read-only', resumedFromThreadId: threadId, cwd,
      model, reasoningEffort, serviceTier, conversationId, conversationTitle,
      configSource: fieldScopes && resolved.configSource,
      title: title?.trim() || (trigger === 'gemini' ? 'Gemini 触发上下文压缩' : '手动压缩上下文'),
      prompt: trigger === 'gemini' ? 'Gemini 请求执行原生 Codex 上下文压缩（/compact）'
        : '用户在 Codex Live 手动触发原生上下文压缩（/compact）',
    });
  });
  const readRollout = () => readThreadRolloutContext(threadId, { codexHome, model, availableModels });
  const initialRollout = readRollout();
  // The previous compaction may have finished over stdio before its rollout was flushed.
  const before = reconcileRolloutContext(latest?.context, initialRollout, latest ?? {});
  const emit = (kind, data = {}, details = {}) => runStore.addEvent(runId, { kind, data, ...details });
  emit('thread_started', { threadId });
  if (before) runStore.updateRunContext(runId, before);

  let child, timer, itemId, observedUsage, account;
  let compactedObserved = false;
  let settled = false;
  let requestId = 1;
  let accountId = 4;
  let stderr = '';

  function finish(status, exitCode, error, finalOutput) {
    if (settled) return false;
    settled = true;
    clearTimeout(timer);
    activeRuns.delete(runId);
    account?.close();
    try {
      runStore.finishRun(runId, { status, exitCode, error, finalOutput, stderr });
    } finally {
      if (child) {
        child.stdin.end();
        terminateChild(child);
      }
    }
    return true;
  }

  function send(method, params, id) {
    if (settled) return;
    try {
      account.write({ id, method, params });
    } catch (error) {
      finish('failed', null, error.message);
    }
  }

  function complete() {
    const rollout = readRollout();
    const fresh = rollout && (!initialRollout || rollout.updatedAt > initialRollout.updatedAt ||
      rollout.usedTokens !== initialRollout.usedTokens || rollout.windowTokens !== initialRollout.windowTokens);
    const sample = fresh ? rollout : observedUsage;
    const after = sample && computeContextTelemetry({ ...sample,
      beforeCompactTokens: before?.usedTokens ?? null, afterCompactTokens: sample.usedTokens,
      compactionCount: Math.max((before?.compactionCount || 0) + 1, rollout?.compactionCount || 1),
      lastCompactedAt: Date.now(), updatedAt: Date.now() });
    const data = {
      beforeTokens: before?.usedTokens ?? null, beforePercent: before?.usedPercent ?? null,
      afterTokens: after?.usedTokens ?? null, afterPercent: after?.usedPercent ?? null,
      windowTokens: after?.windowTokens ?? before?.windowTokens ?? null,
      savedTokens: before && after ? Math.max(0, before.usedTokens - after.usedTokens) : null,
    };
    emit('context_compaction', data, { itemId, status: 'completed' });
    const change = before && after
      ? `: ${before.usedTokens.toLocaleString('en-US')} (${before.usedPercent}%) → ${after.usedTokens.toLocaleString('en-US')} (${after.usedPercent}%) tokens`
      : '';
    runStore.updateRunContext(runId, after || null);
    const next = after?.handoffRecommended
      ? 'Write a short handoff summary and start a fresh Codex thread.'
      : `Continue by resuming thread ${threadId}.`;
    finish('completed', 0, null, `Context compacted${change}. ${next}`);
  }

  function onMessage(line) {
    if (settled || !line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { emit('system_log', systemLog(line).data); return; }
    if (!msg || typeof msg !== 'object') return;
    if (account.handle(msg)) return;
    if (typeof msg.method !== 'string') {
      if (msg.error && [1, 2, 3].includes(msg.id)) {
        finish('failed', null, msg.error.message || 'Compaction failed');
      } else if (msg.id === requestId && Object.hasOwn(msg, 'result')) {
        if (requestId === 1) {
          requestId = 2;
          try { account.initialized(); } catch (error) { return finish('failed', null, error.message); }
          send('thread/resume', { threadId, cwd, excludeTurns: true, ...(model && { model }),
            ...(serviceTier && { serviceTier }),
            ...(fieldScopes && { config: { model_reasoning_effort: reasoningEffort } }) }, 2);
        } else if (requestId === 2) {
          requestId = 3;
          emit('turn_started');
          emit('context_compaction', {}, { status: 'in_progress' });
          send('thread/compact/start', { threadId }, 3);
        }
      }
      return;
    }
    const p = msg.params || {};
    if (p.threadId && p.threadId !== threadId) return;
    if (msg.method === 'error' && p.willRetry === false) {
      finish('failed', null, p.error?.message || p.message || 'Compaction failed');
      return;
    }
    if (requestId < 3) return; // Ignore resume-time snapshots from earlier turns.
    switch (msg.method) {
      case 'item/started':
      case 'item/completed':
        if (p.item?.type === 'contextCompaction') {
          itemId = p.item.id;
          emit('context_compaction', {}, { itemId, status: msg.method === 'item/started' ? 'in_progress' : 'completed' });
        }
        break;
      case 'thread/tokenUsage/updated': {
        const last = p.tokenUsage?.last;
        if (!last) break;
        const context = computeContextTelemetry({ usedTokens: last.totalTokens ?? (last.inputTokens + last.outputTokens),
          windowTokens: p.tokenUsage.modelContextWindow, source: 'app_server' });
        if (context) observedUsage = context;
        break;
      }
      case 'thread/compacted':
        compactedObserved = true;
        break;
      case 'turn/completed':
        if (['failed', 'interrupted'].includes(p.turn?.status)) {
          finish('failed', null, p.turn.error?.message || 'Compaction failed');
        } else {
          complete();
        }
        break;
    }
  }

  try {
    child = spawnCodex(codexBinOverride || resolveCodexBinary(), ['app-server', '--listen', 'stdio://'],
      cwd, codexHome, spawnImpl);
    account = createAccountChannel(child.stdin, onRateLimits, () => accountId++);
    const flushStdout = lineBuffer(child.stdout, onMessage);
    const flushStderr = lineBuffer(child.stderr, line => {
      if (settled || !line.trim()) return;
      stderr += (stderr ? '\n' + line : line).slice(0, TEXT_LIMIT - stderr.length);
      runStore.addEvent(runId, systemLog(line));
    });
    child.stdin.on('error', error => finish('failed', null, error.message));
    child.once('error', error => finish('failed', null, error.message));
    child.once('close', (code, signal) => {
      flushStdout();
      flushStderr();
      const message = compactedObserved ? 'Compaction ended before turn/completed' : 'App-server exited before compaction completed';
      finish('failed', code, `${message} (${signal || code})`);
    });
    activeRuns.set(runId, { readRateLimits: account.read, stop: () => finish('killed', null, 'Run was stopped') });
    const timeout = Number.isFinite(timeoutMs) ? Math.max(5000, Math.min(600000, timeoutMs)) : 180000;
    timer = setTimeout(() => finish('timed_out', null, `Compaction timed out after ${timeout} ms`), timeout);
    timer.unref();
    account.initialize('2.1.0');
  } catch (error) {
    finish('failed', null, error.message);
  }
  return runStore.getRun(runId);
}

function killRun(runId) {
  return activeRuns.get(runId)?.stop() ?? false;
}

function canSteerRun(runId) {
  return activeRuns.get(runId)?.app?.canSteer() ?? false;
}

async function steerRun(runId, prompt) {
  const active = activeRuns.get(runId);
  if (!active) return { steered: false, reason: 'NOT_RUNNING' };
  if (!active.app?.canSteer()) return { steered: false, reason: 'NOT_STEERABLE' };
  return active.app.steer(prompt);
}

module.exports = {
  resolveCodexBinary, clampReasoningEffort, readLocalCodexConfig, resolveExecutionConfig, isValidResumeThreadId,
  startCodexRun, startCodexCompact, killRun, canSteerRun, steerRun, terminateChild, fetchAccountRateLimits,
};
