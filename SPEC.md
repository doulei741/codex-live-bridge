# Codex Bridge 2.0 · Technical specification

## 1. Goal & Scope

Codex Bridge connects Antigravity conversations to local `codex app-server` or `codex exec --json` processes. The auxiliary pane and global view share one offline MCP App. The runtime targets Node.js 20+ on Windows, macOS and Linux.

When Gemini delegates work to Codex:
1. Gemini calls `codex_start` to start a fresh or resumed Codex turn asynchronously. The tool returns the new bridge run ID in `structuredContent.activeRunId` and in the model-facing text.
2. Because `codex_start` finishes immediately and binds to `ui://codex-bridge/monitor.html` (`aux_pane`), Antigravity automatically opens/updates the **"Codex Live"** side pane.
3. The side pane reads `app_get_state` immediately on selection and drains available pages. During a live run a pending 2 s request wakes on a new event or lifecycle change. The monitor shows prompt, messages, commands, outputs, file changes, token usage, elapsed time and thread ID. It supports stopping a run.
4. Gemini immediately calls `codex_wait({ run_id })` to wait for completion and receive the structured final result for independent verification.

---

## 2. Directory Layout

Paths below are relative to the plugin checkout.

- **UI, plugin metadata and documentation**:
  - `ui/*` (monitor, timeline and presentation helpers, template and styles)
  - `plugin/*` (`plugin/plugin.json`, `plugin/mcp_config.json`, `plugin/rules/AGENTS.md`, `plugin/assets/logo.svg`)
  - `SPEC.md`
- **CommonJS runtime and tests**:
  - `src/event-parser.js`
  - `src/codex-runner.js`
  - `src/app-server-turn.js` manages a steerable stdio turn.
  - `src/external-session-watcher.js` tails persisted CLI sessions.
  - `src/settings-store.js` loads shared policy and the model catalog. Both stores use `src/atomic-json.js` for atomic publication.
  - `src/workspace-key.js`, `src/settings-scopes.js` and `src/settings-view.js` share identity, inheritance and preview data between the server and standalone monitor.
  - `src/run-store.js`
  - `src/mcp-server.js`
  - `src/usage.js` formats token telemetry for the UI and the model-facing wait result.
  - `test/event-parser.test.js`
  - `test/run-store.test.js`
  - `test/settings-store.test.js`
  - `test/mcp-server.test.js`
  - `test/codex-runner.test.js` and `test/ui-utils.test.js`
- **Build & Install Scripts**:
  - `scripts/build.mjs`
  - `scripts/install-plugin.mjs`, `install.sh` and `install.ps1` install the checked-in bundle on a fresh clone.
  - `scripts/test.mjs` runs suites with a temporary home, working directory, Codex configuration and plugin data.
  - `scripts/bench.mjs` compares retained heap in fresh V8 processes and measures the isolated stdio round trip.

---

## 3. Core Contracts

### 3.1 Model & Safety Guardrails
- Resolve model, reasoning effort and service tier at run start. Read top-level quoted scalars from `$CODEX_HOME/config.toml`, or `~/.codex/config.toml` when `CODEX_HOME` is unset. Ignore unrelated keys, comments, profiles, and unavailable or malformed settings.
- Resolve **Global → Workspace → Conversation** independently for model, effort, speed and policy before applying the dispatch rules below. An explicit child `auto` delegates that field to ordinary dispatch even when its parent supplies a fixed value. A missing child field follows its parent.
- The ordinary model order is explicit → local → `gpt-6.2-sol`. The ordinary effort order is explicit → `max_effort` environment → local → `high` (review) or `medium` (exec). The runner accepts `extra_high` as an alias for `xhigh`.
- The ordinary speed order is explicit non-auto `service_tier` → local top-level `service_tier` → `default`. Normalize `standard` to `default` and `fast` to `priority`.
- Enforce mode puts each non-auto plugin field first. Cap mode pins a non-auto model and caps effort and speed independently. A speed cap can only lower the ordinary tier, ordered `default < priority < ultrafast`. Default mode inserts each non-auto plugin field immediately after its explicit argument. Auto delegates that field to the ordinary order.
- Resolve capabilities from the Codex model cache (array or `{ models }`), with a built-in fallback catalog. Prefer the highest supported effort at or below the chosen level. A hard cap below the minimum supported effort produces a preview error and prevents dispatch. Record model and effort sources and the explicit requests in `configSource`.
- Each catalog entry exposes `serviceTiers`. Standard is implicit. Merge canonical IDs from `service_tiers` and legacy `additional_speed_tiers`, retaining available names and descriptions in `serviceTierMeta[id]`. Align to the highest supported tier at or below the resolved speed. A known model with no advertised tiers supports standard only. Unlisted custom models have no catalog capability information. Run provenance includes `serviceTierSource`, the original `requestedServiceTier` when provided, and `serviceTierClampedFrom` on model step-down.
- Run metadata records the effort passed to the CLI. With `gpt-6.2-sol` and a loopback Responses provider, the installed `0.171.0-alpha.13.2` CLI sent `xhigh` upstream for `ultra` and passed `max` through. This occurred on both fresh and resumed turns.
- Allowed `sandbox`: `"workspace-write" | "read-only"`.
  - Review always forces `read-only`, including resumed reviews.
- `resolveCodexBinary(platform, env, homeDir)` tries an existing `CODEX_CLI_PATH` first, then the locations below in order.

| Platform | Discovery after the override |
| --- | --- |
| Windows | Newest executable by modification time under `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`, then `codex.exe` from PATH. |
| macOS | `/Applications/Codex.app/Contents/Resources/codex`, the same bundle under `~/Applications`, `/opt/homebrew/bin/codex`, `/usr/local/bin/codex`, `~/.local/bin/codex`, then `codex`. |
| Ubuntu / Linux | `/usr/lib/chatgpt/resources/codex`, `/usr/local/bin/codex`, `/usr/bin/codex`, `~/.local/bin/codex`, `~/.npm-global/bin/codex`, then `codex`. |

- Both transports send prompts via stdin. The exec fallback uses `-`, `--json` and `--skip-git-repo-check` (unless `skipGitRepoCheck === false`).
- `ephemeral` defaults to `false` so Codex persists the session and `codex resume <thread_id>` works.
- Timeout defaults to `600000` ms (clamped `5000..1800000`).

#### Scoped settings and identity

`${dataDir}/settings.json` keeps global fields at the top level. Defaults are `{ model: 'auto', reasoningEffort: 'auto', serviceTier: 'auto', policyMode: 'enforce', updatedAt: null }`. Flat v1/v2 files load without migration, including files without a speed. A global-only file can stay flat. With overrides the file also contains two maps.

| Map | Key | Optional display metadata |
| --- | --- | --- |
| `workspaces` | Full normalized path, e.g. `e:/repo/app` | `label`, `cwd` |
| `conversations` | `conv:<workspaceKey>::<conversationId>` or `thread:<threadId>` | `label`, `workspaceKey` |

- `normalizeWorkspacePath(cwd)` returns `{ key, name, normalized }`. Collapse dot segments and remove trailing separators except at roots. Use forward slashes and lowercase keys for Windows drive and UNC paths. Preserve POSIX case. Display names do not participate in identity.
- Trim identifiers and prefer the workspace-qualified host conversation ID. Fall back to a matching thread override when the preferred entry is absent. With neither identifier available, only workspace and global values apply. Saving the preferred key with its thread alias promotes any thread-only entry, preserves untouched fields and removes the duplicate alias.
- Each override stores one or more validated setting fields, optional metadata and `updatedAt`. `SettingsStore.read()` and `update(fields)` retain their global interface. `readAll()` returns `{ global, workspaces, conversations, updatedAt }`. `resolveForTarget({ cwd, workspaceKey, conversationId, threadId })` returns the effective values, their sources and parent values for editing.
- `updateScope({ scope, key, patch, reset, metadata, aliasThreadKey })` merges the supplied fields under the cross-process write lock. For child scopes, `inherit` or `null` removes a field and `reset: true` clears the entry. Remove an entry when its last setting disappears. Global fields reject both inheritance markers. Each atomic write advances the top-level timestamp monotonically and keeps the 200 most recently updated entries in each map. Reads and dispatches check for changed snapshots.

### 3.2 Normalized Event Schema (`src/event-parser.js`)

Export:
- `parseCodexLine(line: string): ParsedEvent[]`
- `extractChangedFiles(events: NormalizedEvent[]): Array<{ path: string, kind: string }>`

Every event stored in `RunStore` has:
```ts
interface NormalizedEvent {
  seq: number;          // 1-based monotonic per run
  ts: number;           // epoch ms
  kind:
    | 'run_started'
    | 'thread_started'
    | 'turn_started'
    | 'user_steer'
    | 'agent_message'
    | 'reasoning'
    | 'command'
    | 'file_change'
    | 'tool_call'
    | 'web_search'
    | 'todo_list'
    | 'context_compaction'
    | 'turn_completed'
    | 'system_log'
    | 'run_finished';
  itemId?: string;      // stable ID for start -> update -> complete merging in UI
  startedAt?: number;   // first observation of this item, epoch ms
  durationMs?: number | null; // observed elapsed ms; null for a lone completion
  status?: 'in_progress' | 'completed' | 'failed' | 'killed' | 'timed_out';
  data: Record<string, unknown>;
}
```

Mapping from real `codex exec --json` (`codex-cli 0.171.0`) stdout lines:
1. Blank lines → `[]`.
2. Non-JSON lines (e.g. `2026-... ERROR codex_models_manager...`) → `[{ kind: 'system_log', data: { level: line.includes('ERROR') ? 'error' : 'info', text: truncated } }]`.
3. `type === 'thread.started'` → `{ kind: 'thread_started', data: { threadId: obj.thread_id } }`.
4. `type === 'turn.started'` → `{ kind: 'turn_started', data: {} }`.
5. `type === 'turn.completed'` → `{ kind: 'turn_completed', data: { usage: obj.usage || null } }`.
6. `type === 'turn.failed'` or `type === 'error'` → `{ kind: 'system_log', data: { level: 'error', text: obj.message || obj.error?.message || JSON.stringify(obj) } }`.
7. `type === 'item.started' | 'item.updated' | 'item.completed'` with `item = obj.item`:
   - `phaseStatus`: `'completed'` if `item.completed` (or `item.status === 'completed'`), `'failed'` if `item.status === 'failed'`, else `'in_progress'`.
   - `item.type === 'agent_message'`: `{ kind: 'agent_message', itemId: item.id, status: phaseStatus, data: { text: item.text || '' } }`
   - `item.type === 'reasoning'`: `{ kind: 'reasoning', itemId: item.id, status: phaseStatus, data: { text: item.text || (Array.isArray(item.summary) ? item.summary.join('\n') : '') } }`
   - `item.type === 'command_execution'`: `{ kind: 'command', itemId: item.id, status: phaseStatus, data: { command: item.command || '', output: truncate(item.aggregated_output || '', 65536), exitCode: item.exit_code ?? null } }`
   - `item.type === 'file_change'`: `{ kind: 'file_change', itemId: item.id, status: phaseStatus, data: { changes: normalizeChanges(item.changes) } }`
   - `item.type === 'mcp_tool_call'`: `{ kind: 'tool_call', itemId: item.id, status: phaseStatus, data: { server: item.server || '', tool: item.tool || '', arguments: item.arguments, result: truncateJson(item.result, 16384), error: item.error || null } }`
   - `item.type === 'web_search'`: `{ kind: 'web_search', itemId: item.id, status: phaseStatus, data: { query: item.query || '' } }`
   - `collab_tool_call` produces a subagent tool row with its tool name and bounded agent-state result. Agent messages retain reported `commentary` and `final_answer` phases. Commentary appears in the dialogue without replacing the final answer. Older CLI versions can omit the phase. [Codex exec event types](https://github.com/openai/codex/blob/main/codex-rs/exec/src/exec_events.rs)
   - `item.type === 'todo_list'`: `{ kind: 'todo_list', itemId: item.id, status: phaseStatus, data: { items: Array.isArray(item.items) ? item.items : [] } }`
   - `item.type === 'error'`: `{ kind: 'system_log', itemId: item.id, status: 'failed', data: { level: 'error', text: item.message || JSON.stringify(item) } }`
   - Any unknown `item.type`: `{ kind: 'system_log', itemId: item.id, status: phaseStatus, data: { level: 'info', text: `[${item.type}] ${truncateJson(item, 4096)}` } }`

Truncation rule:
- Any single `output` / `text` field exceeding 65,536 chars MUST be truncated cleanly with suffix `\n... [truncated N chars]`.

### 3.3 Run Store (`src/run-store.js`)

The store persists details and events in `${dataDir}/runs/<runId>.json`. Publication is atomic, debounced during execution and immediate on bridge start and completion. All running runs are hot. Up to six durably saved finished runs share an access-ordered LRU. A cold entry retains its summary and snapshot bookkeeping with `events: null`. `getRun` and `getEvents` rehydrate and promote it. Listing summaries does not rehydrate. Without a data directory the store retains all payloads in memory. During a disk outage it keeps the only complete copy until publication succeeds.

Data structures:
```ts
type SettingsScope = 'global' | 'workspace' | 'conversation';
interface RunSummary {
  runId: string;
  source: 'bridge' | 'external';
  externalReadOnly?: boolean;
  ephemeral?: boolean; // A temporary thread ID is usable for tracing this run only.
  activityPreview?: string;
  configSource?: {
    modelSource: string; effortSource: string; serviceTierSource?: string;
    requestedModel?: string; requestedEffort?: string; requestedServiceTier?: string;
    capabilityClampedFrom?: string; serviceTierClampedFrom?: string;
    modelScope?: SettingsScope; effortScope?: SettingsScope; serviceTierScope?: SettingsScope;
    settingsScope?: SettingsScope;
  };
  title: string;
  conversationId?: string | null;
  conversationTitle?: string | null;
  mode: 'exec' | 'review' | 'compact';
  trigger: 'gemini' | 'user' | 'manual';
  canSteer: boolean;
  steeredMessages: Array<{ text: string, ts: number }>;
  model: string;
  reasoningEffort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  serviceTier: 'default' | 'priority' | 'ultrafast' | '';
  sandbox: 'workspace-write' | 'read-only';
  cwd: string;
  status: 'running' | 'completed' | 'failed' | 'killed' | 'timed_out';
  threadId: string | null;
  resumedFromThreadId: string | null;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number;
  exitCode: number | null;
  eventCount: number;
  commandCount: number;
  filesChanged: Array<{ path: string; kind: string }>;
  context: {
    usedTokens: number;
    windowTokens: number;
    usedPercent: number;
    remainingTokens: number;
    status: 'normal' | 'warn' | 'critical';
    source: 'rollout' | 'app_server' | 'estimate';
    compactionCount: number;
    handoffRecommended?: boolean; // Older snapshots can omit this derived signal.
    lastCompactedAt: number | null;
    beforeCompactTokens?: number;
    afterCompactTokens?: number;
    updatedAt: number;
  } | null;
  usage: {
    input_tokens?: number;
    cached_input_tokens?: number;
    output_tokens?: number;
    reasoning_output_tokens?: number;
  } | null;
}

interface RunDetail extends RunSummary {
  prompt: string;
  finalOutput: string;
  stderr: string;
  error: string | null;
}
```

Requirements:
- Max events per run: `2000` (if exceeded, drop oldest non-terminal events or cap gracefully while keeping monotonic `seq`).
- Max retained runs per source: `50` (newest first; never evict a `running` run).
- `getEvents(runId, afterSeq = 0, limit = 200)` returns `{ events, nextSeq, hasMore, firstRetainedSeq }`. The monitor uses the retention boundary when trimming its DOM. A client cursor ahead of a recovered server snapshot gets `resetCursor: true` and replays retained events.
- `waitForChange(runId, afterSeq, waitMs)` checks the cursor at subscription time. Matching appends resolve the promise in the same event-loop turn. Creation, terminal transitions and clearing finished history wake all subscribers. Timeout and notification both detach the subscription, clear its timer and release empty listener sets.
- The store clocks items across updates using distinct maps per run. Running items show elapsed wall time since their first observation. The terminal event carries the final measured duration. Old snapshots with retained item pairs can reconstruct timing on load.
- Snapshot publication retries transient Windows `EPERM`, `EBUSY` and `EACCES` errors with bounded backoff. A fully written snapshot that still cannot be renamed is recoverable on startup using its event count.
- `waitForRun(runId, timeoutMs)` resolves immediately if run is already terminal, or resolves as soon as run finishes, or resolves with `{ timedOutWaiting: true, run }` if `timeoutMs` elapses (note: `waitForRun` timeout does NOT kill the run unless explicitly killed — it returns current live progress so Gemini can call `codex_wait` again).
- `codex_wait` defaults to 120,000 ms. The tool accepts nonnegative integer deadlines up to an effective 150,000 ms to stay within the host's 180 s RPC timeout. A checkpoint returns `timedOutWaiting: true` and the current live run. Call again with the same bridge run ID.
- `clearFinishedRuns()` removes non-running runs from store & disk index; never touches `running` runs.
- Each bridge snapshot carries its writer PID outside the public run metadata. A periodic directory scan imports snapshots from siblings, detects removals, skips unchanged files and wakes subscribers. An exited owner permits crash recovery. Legacy records receive a ten-minute freshness window before being considered interrupted. Only the process holding the original child handle may stop it.
- The external watcher discovers root CLI turns from today's and yesterday's rollout directories. It tracks byte offsets, retains incomplete UTF-8 characters and lines, and bounds reads per pass. Directory notifications supplement periodic polling. All discovery handles are released on close.
- Tool calls mark the watcher active. Discovery runs every second while a client has been active within 30 seconds or an external run is running. Idle discovery runs every 15 seconds. A client call or filesystem notification restores the active cadence. The tailer also releases heavy fields after a terminal external snapshot.
- Use session metadata and turn attribution to identify exec runs. Skip child threads and prefer bridge runs with a matching thread ID. External IDs use the `ext-` prefix. Expose completed messages, commands and timing, changes, reasoning, subagent activity, extension searches/tools and image views using the existing timeline vocabulary. Keep model, effort, sandbox, prompt, final answer and token counters in the run detail. Read `service_tier` from `event_msg.thread_settings_applied`'s `thread_settings` and from `turn_context`. Summaries and details include `serviceTier`; an empty value means the run did not record its speed.
- The most recent turn-start and terminal records determine status. An interrupted abort is killed, other aborts fail. A quiet incomplete turn beyond ten minutes is considered failed unless a live writer lock is detected. The monitor reads external history from rollout files. Clearing a monitor entry leaves the underlying rollout intact.
- When a bridge dispatch resumes an observed, completed CLI turn, that earlier external turn remains part of the dialogue. The watcher leaves the continuation to the bridge so the new round appears once.

### 3.4 Codex Runner (`src/codex-runner.js`)

- Transport selection follows the explicit runner option, then `CODEX_BRIDGE_TRANSPORT` (`exec` or `app-server`), then executable type. JavaScript overrides default to exec. Native binaries default to `app-server --listen stdio://`.
- On Codex CLI 0.177.3 the client sends `initialize` → `initialized` → `thread/start` or `thread/resume` → `turn/start`. Accept responses and notifications without a `jsonrpc` field. Set approval policy to `never`, reject interactive requests with `-32601` and pass the resolved sandbox, working directory, model, speed and effort. Native deltas for messages, commands and reasoning share a 150 ms flush timer and a 65,536-character limit per item. The completed item supplies the authoritative text. Map token totals to usage and the last sample to context.
- `canSteerRun` requires a locally owned active turn ID. `steerRun` sends `turn/steer` with that ID as `expectedTurnId` and a unique `clientUserMessageId`. Record one `user_steer` event per acknowledgement, ignoring prompt echoes. Expire the request after 10 s. Stop sends `turn/interrupt` before closing stdin. A failed handshake or unexpected exit fails the turn without replaying its prompt.
- 原生程序默认通过 `codex app-server` 的标准输入输出通信，JavaScript 启动器默认走 `exec`，可用 `CODEX_BRIDGE_TRANSPORT` 覆盖。仅持有活动轮次的进程可通过 `turn/steer` 插话。确认后记录一次用户指令，超时或拒绝时显式插话会报错，自动模式可转入排队。停止时先发送 `turn/interrupt`。
- `startCodexRun` and `startCodexCompact` forward optional `fieldScopes` to `resolveExecutionConfig`. When a field comes from `plugin_enforce`, `plugin_cap` or `plugin_default`, record the field's scope in `configSource`. The most specific applied scope, including the policy that governed the choice, becomes `settingsScope`. Explicit requests and capability adjustments remain visible.
- The runner also exports `resolveCodexBinary()`, `readLocalCodexConfig()`, `clampReasoningEffort(effort, fallback)`, `isValidResumeThreadId()` and `killRun(runId)`.
- For follow-up work, pass the prior `threadId` as `resume_thread_id`. Each invocation creates its own bridge run, tracks `resumedFromThreadId`, and passes the prompt on stdin. A missing or expired Codex session surfaces as a failed run. Use persistent sessions for work that needs a follow-up.
- Both fresh and resumed execs pass `-c service_tier="<resolved>"`, including an explicit `default` to override a faster local default. Fresh runs set the sandbox and working directory with exec flags. Resumed runs use `codex exec resume --json --model <model> -c model_reasoning_effort="<effort>" -c service_tier="<resolved>" -c sandbox_mode="<sandbox>" -o <file> [--skip-git-repo-check] [--ephemeral] <thread_id> -`, with the working directory supplied to `spawn`.
- Supports dependency injection (`spawnImpl` or `codexBinOverride`) for deterministic unit & integration tests without invoking live OpenAI APIs!
- Handles line-buffered UTF-8 streaming across arbitrary chunk boundaries (including `\r\n` and multi-byte UTF-8 characters split across chunks).
- Tracks the last `agent_message` text as `finalOutput` (fallback to `-o outFile` if present, cleaned up safely on close/error).
- Killing a run on Windows: sends `child.kill()` and invokes `taskkill /pid <pid> /T /F` (best-effort, ignoring errors if already exited) so grandchild PowerShell/node processes do not linger.
- Guarantees idempotent completion: `close`, `error`, `kill`, and `timeout` races can only transition a run to a terminal state ONCE.
- On macOS and Linux the child leads a detached process group. Termination sends `SIGTERM` to the group and schedules an unref’d `SIGKILL` after 1500 ms for surviving descendants. If the group cannot be signaled, the runner falls back to its child.

### 3.5 MCP Server (`src/mcp-server.js`)

Stdio JSON-RPC 2.0 MCP server supporting:
- CLI flags: `--data-dir <path>` (defaults to `process.env.CODEX_BRIDGE_DATA_DIR || os.tmpdir()/codex-bridge-data`).
- `initialize` returns `capabilities: { tools: {}, resources: {} }` and `serverInfo: { name: 'codex-bridge', version: '2.0.0' }`.
- `ping`: `{}`.
- `resources/list`: lists `ui://codex-bridge/monitor.html` (`mimeType: "text/html;profile=mcp-app"`, `_meta: { ui: { prefersBorder: false } }`).
- `resources/read`: reads HTML fresh from `process.env.CODEX_BRIDGE_UI_HTML || path.join(__dirname, '..', 'dist', 'ui.html')` with `mimeType: "text/html;profile=mcp-app"`.
- `tools/list`: exposes:
  1. `codex_start` (with `_meta.ui.resourceUri = "ui://codex-bridge/monitor.html"` and `_meta["com.google.antigravity/ui"].entrypoints = [{ type: "aux_pane", title: "Codex Live" }, { type: "global", title: "Codex Live" }]`). **All parameters optional** so `{}` opens the monitor cleanly.
  2. `codex_wait` (required: `run_id`, optional: `wait_timeout_ms`).
  3. `codex_status` (optional: `run_id`).
  4. `codex_kill` (required: `run_id`).
  5. `app_get_state` (app-only) accepts an optional `selected_run_id`, `workspace_key`, `after_seq`, `limit`, `known_run_count`, `known_status`, and integer `wait_ms` (default 0, clamped to 0–2500). Pending events, changed selection/count/status, or an absent requested run return immediately. After a wake, rebuild the snapshot so the sidebar sees lifecycle changes. Large pages observe a 384 KiB event budget and always return at least the next available event. Follow `hasMore` with `nextSeq`.
  6. `app_kill_run` (`_meta: { ui: { visibility: ["app"] } }`).
  7. `app_clear_finished` (`_meta: { ui: { visibility: ["app"] } }`).
  8. `app_get_settings` and `app_update_settings` are app-only. Both accept optional `scope`, `run_id`, `cwd`, `workspace_key`, `conversation_id` and `thread_id`. The update also accepts `label`, `reset` and any subset of `model`, `reasoning_effort`, `service_tier` and `policy_mode`. Unknown update arguments are invalid. Both updates and `codex_start` accept speeds `auto`, `default`, `standard`, `priority`, `fast` and `ultrafast`. Only child settings updates accept `inherit`.
  9. `codex_compact` accepts `thread_id` or a `run_id` with a persistent Codex thread, plus optional `cwd`, `conversation_id`, `conversation_title` and `wait_timeout_ms`. It inherits missing dispatch metadata from the latest run on that thread. The default wait is 120 s, capped at 150 s. Zero returns `{ action: 'compacting', activeRunId, threadId, run }` immediately. A positive wait returns `{ action: 'compacted', activeRunId, threadId, timedOutWaiting, run, context }`. Check `timedOutWaiting` and `run.status` for the actual outcome. Continue a timed-out wait with `codex_wait`.
  10. `app_compact_thread` is app-only, accepts the same target IDs, starts compaction asynchronously and returns the immediate result above. Either tool rejects a missing or invalid target with RPC error `-32602`. A running turn, including a live external CLI turn or compaction, returns a tool error with `isError: true` and `structuredContent: { run: null, errorCode: 'THREAD_BUSY' }`. A finished external thread can be compacted.
  11. `app_refresh_quota` is app-only (`inputSchema: { type: 'object', properties: {} }`). Reuses an active `app-server` child when present or runs a short-lived `account/rateLimits/read` (`excludeResetCreditDetails: true`), throttled/deduplicated across clicks (15 s cooldown) and persisted atomically to `${dataDir}/quota.json` via `src/quota-store.js`. `app_get_state` includes the cached `quota` snapshot plus `threadTurns` (lightweight dialogue records for every turn of the selected thread, bounded to keep IPC compact).
- For a resumed start or compaction, use the latest persistent thread's working directory and conversation ID when the caller omits them. A new dispatch without a working directory uses the server's current directory. Apply the current settings to that target. Start and wait headers report actual model, effort and `speed=<tier>`. When a child policy or value applies, policy feedback names the workspace or conversation scope. Global feedback retains its original wording.
- Size safety: `structuredContent` returned from `codex_start` MUST stay compact (< 256 KiB, well under Antigravity's 1 MiB trajectory cap).

#### Bottom composer · 底部输入栏

Both tools below use app-only visibility and reject unknown arguments.

- `app_send_message` requires a nonblank `prompt`. Optional fields are `delivery` (`auto`, `steer`, `queue`), `run_id`, `thread_id`, `cwd`, `workspace_key`, `conversation_id`, `conversation_title` and `sandbox`. Resolve the active turn by thread even when the selected run is older. An external or peer-owned active turn returns `EXTERNAL_RUNNING`. Idle sends start a user turn, resuming persistent history when available. The default `auto` steers when possible and queues otherwise. Results identify `activeRunId`, `threadId` and action `started`, `steered` or `queued`.
- `app_cancel_queued({queue_id})` returns `{ cancelled, queueId }`. The selected thread's `queuedMessages` appear in `app_get_state`. One server holds at most ten pending messages per thread in memory, using the run ID until the thread ID arrives. Only an owned successful completion advances the FIFO. Each follow-up resolves the current scoped settings at dispatch. Failed, stopped or timed-out runs keep pending messages visible. A server restart discards pending messages.
- Older snapshots default to `canSteer: false`, empty guidance and a Gemini trigger for exec/review or manual for compaction. The latest 20 acknowledged instructions retain up to 2,000 characters each in `steeredMessages`. Per-run `codex_status` and `codex_wait` include that field and a `User mid-turn guidance` block. A matching `codex_start` reports direct turns since the most recent Gemini dispatch via `recentUserTurns` and `Note [USER_TURNS]`. Match by thread ID or by workspace plus host conversation ID.

底部输入栏通过 `app_send_message` 新建或续接对话，也可实时插话或排队。Enter 发送，Shift+Enter 换行，输入法组字期间不提交。外部 CLI 和其他窗口的活动任务仅可查看。旧服务返回 `Unknown tool` 时保留草稿并提示重连。实时插话在对话筛选和 Markdown 导出中可见。

`app_get_state` 返回当前线程的 `queuedMessages`，`app_cancel_queued` 按 ID 取消。每个线程最多排队 10 条，重启后清空。本进程的任务成功结束后才依次派发，并重新读取全局、工作区和对话配置。失败、中止或超时会保留待发指令。Gemini 可在等待和状态结果中查看实时插话，下次派发时会收到上次派发以来用户直接发送的轮次摘要。

#### Settings requests and responses

Resolve a supplied `run_id` using the run and its latest persistent thread identifiers. Explicit target fields take precedence. Resolve relative working directories against the server's current directory. Without a requested scope, edit the most specific addressable scope, falling back to global for untargeted calls. Reject a targeted update that would otherwise fall through to global. An unknown run, unsupported scope, missing workspace or conversation key for an explicit child scope, or invalid update returns RPC error `-32602` before writing.

Both tools return `localConfig` and `availableModels` alongside the following fields.

| Fields | Meaning |
| --- | --- |
| `scope`, `target` | Edited scope and target keys, display names, working directory, `canTargetWorkspace` and `canTargetConversation`. |
| `settings`, `fieldScopes`, `activeScope` | Merged settings for this target, source of each field and most specific existing override (global if none). |
| `scopeSettings`, `inherited` | Raw edited values with `inherit` for absent fields, and parent `{ value, from }` per field. Global has no parent. |
| `effectivePreview`, `scopePreview` | Automatic exec previews for the whole target and for the edited scope plus its parents. Editing global settings excludes both child scopes from the latter. |
| `hasWorkspaceOverride`, `hasConversationOverride`, `overrideKeys` | Indicators for this target and arrays of all customized workspace and conversation keys. |

`app_get_state` and `codex_start` include a `settingsSummary` for the selected run or dispatch target. With only a workspace filter, the monitor gets that workspace's summary. The summary includes merged settings, `effectiveModel`, `effectiveEffort`, `effectiveServiceTier`, `activeScope`, `targetWorkspaceKey`, `targetConversationKey`, both override indicators and `overrideKeys`.

### 3.6 Monitor

- `codex_start` accepts optional strings `conversation_id` and `conversation_title`. Gemini supplies a topic title and reuses the host ID when available. Each round has its own bridge run ID.
- `ui/threads.js` groups runs into connected components. A nonempty conversation ID joins turns in the same normalized workspace. Codex thread and resume IDs connect turns transitively. Titles label conversations. The oldest retained run identifies a group, and its turns read oldest first.
- The workspace filters use full normalized paths. Basenames label workspace groups and tooltips show the full paths. The active strip spans workspaces at every width. The sidebar appears at 780 px, with compact selectors below that breakpoint.
- Each turn uses a ChatGPT / Codex Desktop layout: a right-aligned prompt bubble (up to ten lines in full before offering expansion), a left-aligned GPT response starting with a collapsed-by-default thinking/activity pill (`思考中` / `思考了 Xs`), zero-XSS Markdown (including GFM tables, blockquotes, rules, inline code and copyable fences), a dedicated **已编辑 N 个文件** card, and a compact action footer. `app_get_state` delivers `threadTurns` so every turn's prompt, reply, edited files and steered messages appear immediately, while historical step timelines stay lazy until expanded, searched, filtered or exported.
- Real-time quota (`src/quota-store.js`, `ui/quota.ts`) merges `account/rateLimits/updated` notifications from active `app-server` turns and rollout `token_count.rate_limits` with zero background polling, exposing a top-bar ring pill, sidebar footer summary, and popover with window progress bars, reset countdowns, and on-demand **刷新额度** (`app_refresh_quota`). Timers and polling pause when hidden. Revealing the pane starts an immediate read.
- The top-bar pill shows the target's active scope and effective model, effort and speed. Changing the selection or workspace filter refreshes the open drawer. The sidebar marks custom workspace and conversation settings. The drawer opens at the most specific override, otherwise at the most specific available scope. Disable tabs that lack a target.
- **当前对话** and **当前工作区** offer per-field **继承** and a **恢复继承** reset when customized. **全局默认** offers **恢复自动** to restore the three automatic choices and Enforce. The preview includes the edited scope and policy. Disable unsupported effort and speed options using that scope's resolved model, including an inherited model. Running cards, sidebar rows, turn headers and Markdown exports retain the actual model, effort and speed of each turn.
- Both demo themes use in-memory settings. The **roadshow-ppt** workspace overrides speed with `priority`. **检查轨迹回放** overrides model and effort with `gpt-6.2-sol` and `high`. Reloading restores the seeded values.

- Keep a timeline node per item or standalone sequence. Merge phases by item ID. Preserve command expansion, selected output text and output scroll during incremental updates. A generation identifies the selected run and invalidates requests after a switch or stop.
- Render the supported Markdown subset for messages and final answers. Escape user content before emitting headings, lists, emphasis, inline code and copyable fenced code. Keep shell wrappers available in command details, tooltips, copy and export.
- Filter counts reflect timeline items. Search with `/`, clear with Escape, move between runs with `j` and `k`, expand or collapse command output, or jump to the live step above the footer.
- The Markdown export traverses every turn of the selected thread in order, including metadata, prompts, retained commands and outputs, changed files, commentary and final answers. Export is available after the view drains the thread’s pages. The model-facing completion and UI show input, cache hit percentage, output and reasoning token counts when supplied.
- Only offer `updateModelContext` when advertised. It attaches a concise summary of the selected run for the next conversation turn. File viewing uses the SDK request mechanism with the Antigravity `toggle-aux-pane` method, `fileView`, a file URI and a validated result. The server relays the client's negotiated `com.google.antigravity/ui` aux-pane entrypoint in `hostSupportsAuxPane`; the view also checks its host capabilities. Other hosts can still read the changed paths. [Antigravity MCP Apps](https://antigravity.google/docs/mcp-apps/)

### 3.7 Implementation choices

- Reuse the maintained Apache-2.0 [Codex app-server protocol](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md), its [turn types](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/v2/turn.rs) and [native steering semantics](https://github.com/openai/codex/blob/main/codex-rs/tui/src/app_server_session.rs). The Rust TUI targets a terminal. The embedded composer uses the existing MCP Apps client, and the CommonJS runner communicates directly with the installed binary across platforms. The build exposes the pinned SDK's Zod helpers as static imports so esbuild can omit unused modules without dropping protocol validation.

- Reuse the bridge’s workspace normalizer, write lock and atomic JSON snapshots. The MIT-licensed CommonJS [nconf provider](https://github.com/indexzero/nconf/blob/master/lib/nconf/provider.js) supports [layered stores](https://github.com/indexzero/nconf/blob/master/README.md). Its default colon-separated names conflict with literal Windows and conversation keys, and its [runtime dependencies](https://github.com/indexzero/nconf/blob/master/package.json) include `ini` and `yargs`. Reviewed [1.0.0-beta.2, April 2025](https://github.com/indexzero/nconf/releases).

- Native compaction uses the installed Codex app-server over stdio on all supported platforms. The bridge uses the upstream lifecycle and the monitor’s existing MCP Apps SDK for host reminders. Both upstream projects publish protocol implementations and tests. [App-server protocol and setup](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md) · [Native compaction tests](https://github.com/openai/codex/blob/main/codex-rs/app-server/tests/suite/v2/compaction.rs) · [MCP Apps context-update examples](https://github.com/modelcontextprotocol/ext-apps/blob/main/src/app.examples.ts)

- The [Codex usage schema](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/v2/TokenUsageBreakdown.ts) exposes input and cached input separately. Reuse those counters, the bridge’s conversation bindings and its existing Markdown exporter. The [Codex terminal status line](https://github.com/openai/codex/blob/main/codex-rs/tui/src/bottom_pane/status_line_setup.rs) targets the Rust TUI. The embedded monitor can build a local handoff from loaded turns without a second process or a model call.

- Reuse the installed Apache-2.0 Codex CLI for session storage, resume and speed selection. Its [exec parser](https://github.com/openai/codex/blob/main/codex-rs/exec/src/cli.rs) accepts config overrides, and its [model catalog types](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/openai_models.rs) supply per-model tier descriptions. The bridge reads three top-level TOML scalars. A [general TOML parser](https://github.com/iarna/iarna-toml/blob/latest/lib/toml-parser.js) would add runtime modules. The MIT-licensed [AI SDK Codex CLI provider](https://github.com/ben-vargas/ai-sdk-provider-codex-cli/blob/main/package.json) is an ESM provider with AI SDK dependencies and a Node 22 minimum. The existing CommonJS runner can pass the same override on Node 20 without that dependency.
- Use Node's built-in timers and filesystem APIs in the CommonJS server. The Windows rename fallback in graceful-fs is asynchronous and expects an absent destination. The bridge publishes replacements synchronously with bounded retries. [Node timers](https://github.com/nodejs/node/blob/main/lib/timers.js) · [graceful-fs rename implementation](https://github.com/isaacs/node-graceful-fs/blob/main/polyfills.js)
- Reviewed MIT-licensed node-tail 2.2.6, which attaches a Tail instance to a known file. The bridge needs discovery across date directories, shared byte budgets and session ownership, so it uses Node filesystem primitives and the existing event schema. [node-tail documentation](https://github.com/lucagrulla/node-tail) · [implementation](https://github.com/lucagrulla/node-tail/blob/master/src/tail.js)
- Reviewed npm's ISC-licensed write-file-atomic 8.0.0. It introduces a runtime dependency and queues same-path writes within one Node process. Settings reuse the bridge's Windows rename retry helper and serialize read-modify-write across processes. [documentation and releases](https://github.com/npm/write-file-atomic) · [implementation](https://github.com/npm/write-file-atomic/blob/main/lib/index.js)
- Bundle the official `@modelcontextprotocol/ext-apps` public entry and share Zod with the `zod/mini` response schema for `toggle-aux-pane`. The pinned SDK’s `Protocol.request` calls the compatibility layer’s `safeParse`; Mini schemas take its Zod 4 branch. The build retains English and Simplified Chinese diagnostic dictionaries, emits UTF-8 directly and minifies CSS. The prebundled `app-with-deps` entry embeds a separate validator runtime. Distributed licenses are in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt). [App implementation](https://github.com/modelcontextprotocol/ext-apps/blob/main/src/app.ts) · [SDK protocol](https://github.com/modelcontextprotocol/typescript-sdk/blob/v1.x/src/shared/protocol.ts) · [Zod Mini](https://github.com/colinhacks/zod/tree/main/packages/zod/src/v4/mini)
- The markdown-it renderer implements a broader token pipeline, and morphdom accepts a target DOM tree. The monitor needs a small escape-first markup subset and already receives an item ID and sequence for each incremental edit. [markdown-it renderer](https://github.com/markdown-it/markdown-it/blob/14.1.0/lib/renderer.mjs) · [morphdom reconciler](https://github.com/patrick-steele-idem/morphdom/blob/master/src/morphdom.js)
- The ISC-licensed lru-cache package supplies general eviction policies. A native insertion-ordered Set lets RunStore tie eviction to durable snapshot publication without adding a server dependency. The MIT-licensed path-browserify package implements POSIX paths. The workspace helper also handles Windows drive and UNC paths in the browser. [lru-cache implementation](https://github.com/isaacs/node-lru-cache/blob/main/src/index.ts) · [path-browserify](https://github.com/browserify/path-browserify)

---

### 3.8 Context measurements and native compaction · 上下文统计与原生压缩

The model catalog exposes raw `contextWindow`, `effectiveContextWindowPercent` (default 95), `effectiveContextWindow` (rounded down) and optional `autoCompactTokenLimit`. The fallback catalog includes `gpt-6.3-astra` with a 272,000-token window and 258,400 effective tokens. For a snapshot of current occupancy, read the **last** token usage in the rollout or native app-server notification. The reported model context window takes precedence over the catalog’s effective window. An exec completion can estimate occupancy from that turn’s input plus output. Older snapshots and unknown windows can have `context: null`.

Rollouts for bridge-owned threads supply only telemetry. External CLI rollouts also supply timeline events. The raw `compacted` marker and its matching `ContextCompaction` completion represent one compaction. Persistent exec runs refresh from disk at completion, and waits and compactions can read the latest thread measurement directly, independently of watcher polling.

Historical runs retain their own measurements. When compaction succeeds before a fresh token count is available, the meter shows a pending reading. An ephemeral run can show estimated pressure and recommend a fresh thread. Manual compaction and same-thread reminders require a persistent target.

`startCodexCompact` starts `codex app-server --listen stdio://`, initializes the connection, resumes the target with `excludeTurns: true`, and calls `thread/compact/start`. Its read-only bridge run groups immediately with the same thread. The client matches replies by ID and notifications by method, tracks compaction items and token updates, and finalizes on `turn/completed`. The native timeout defaults to 180 s (5–600 s). Cancellation, failure and timeout terminate the child. When readings exist, the final event and reply report before/after occupancy.

For scoped compaction the latest persistent profile supplies the requested values. Apply the resolved policy and model limits before passing `model`, `serviceTier` and `config.model_reasoning_effort` to [thread/resume](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/v2/ThreadResumeParams.ts).

### 3.9 Thread reuse, cache and handoff · 线程复用、缓存与交接

**Thread reuse.** For the same task, keep the prompt prefix stable by passing the previous `run.threadId` as `resume_thread_id`. For a fresh `codex_start` with a nonempty effective prompt and `conversation_id`, search persistent bridge and external runs newest first in the same normalized workspace and conversation. Skip busy threads and those whose latest persistent turn did not complete successfully. Refresh the candidate’s rollout before checking health. A missing reading is acceptable. An available reading must be `normal` with no handoff recommendation.

When eligible, the response adds one `Tip [THREAD_REUSE]` line and `structuredContent.reusableThread` with `threadId`, `runId`, `title`, nullable `usedPercent` and `status`. The requested fresh run always starts independently of the suggestion. Explicit resumes and monitor-only requests omit it.

**线程复用。** 同一任务默认传入 `resume_thread_id` 续接。新任务提供 `conversation_id` 时，桥接服务按时间从新到旧查找同工作区、同对话的持久线程，并刷新候选线程的用量。只有空闲、最后一轮成功完成、无占用告警和交接建议的线程才会触发 `Tip [THREAD_REUSE]`。缺少用量时 `usedPercent` 为 `null`。建议仅供后续选择，新一轮仍按原请求启动。

**Prompt cache.** The panel shows the latest turn’s `cached_input_tokens / input_tokens` rounded to a whole percent and capped at 100%. Both values must be safe integers, with positive input and nonnegative cached input. A valid zero displays as 0%. Missing or invalid counters leave the cache label hidden. The panel appends the compaction count when positive.

**缓存命中率。** 面板将本轮缓存输入 token 数除以输入 token 总数，四舍五入为整数百分比，最高显示 100%。有效零值显示“缓存 0%”，计数缺失或无效时省略该项。窗口占用率单独计算，有压缩记录时显示累计次数。

**Advisory priority.** `codex_wait`, per-run `codex_status` and completed `codex_compact` return `context` and nullable `contextAdvisory`. Resumed `codex_start` also surfaces the advisory in text. Round occupancy to one decimal place and cap it at 100%. Recompute `handoffRecommended` after reconciling the latest measurement with retained compaction history.

| Condition in priority order | Signal | Next step |
| --- | --- | --- |
| ≥2 compactions and ≥70% used, or ≥65% with a known `afterCompactTokens` equal to `usedTokens` | `CONTEXT_HANDOFF_RECOMMENDED` | Summarize the work and start a fresh thread without `resume_thread_id`. |
| ≥85% | `CONTEXT_CRITICAL` | Prioritize native compaction, then check the result. |
| ≥70% | `CONTEXT_WARNING` | Compact before the next large follow-up. |
| Otherwise | None | Resume the same thread for the same task. |

**交接优先。** 已压缩至少两次且占用再次达到 70%，或刚压缩后的读数仍达到 65%，优先返回 `CONTEXT_HANDOFF_RECOMMENDED`。此时即使占用状态仍为 `normal`，面板也显示“建议交接换新”，侧栏和运行卡片标注“换新”。其他情况下，达到 70% 显示“建议压缩”，达到 85% 显示“即将占满 · 优先压缩”。待当前轮次结束后，可用 `app_compact_thread` 或 `codex_compact` 压缩并检查结果。

The warning, critical and handoff states offer **复制交接** once the selected conversation has loaded. The Markdown draft includes the workspace, task, previous thread ID, available context, unique changed paths, recent turn titles and a final-answer excerpt. Hosts advertising `updateModelContext` can receive a reminder for a persistent thread. Copying alone never sends a message.

出现上述提示时，可用 **复制交接** 获取 Markdown 草稿，核对已完成的修改、关键文件、约束、剩余工作和验证状态。交接或切换到无关任务时，用相关摘要开启新线程，省略 `resume_thread_id`。宿主支持时，可用 **提醒 Gemini** 或 **提醒交接换新** 将对应建议附加到下一轮模型上下文。

## 4. Verification & Acceptance Criteria

1. `npm run build` produces a self-contained single-file `dist/ui.html` under 350 KiB using the official MCP Apps SDK.
2. `npm test` (`node --test`) passes 100% with zero skipped tests, covering:
   - Real `codex-cli 0.171.0` JSONL samples, split UTF-8 chunks, malformed/non-JSON diagnostic lines, 64 KiB truncation, unknown item types.
   - Concurrent runs, cursor pagination (`after_seq`), persistence reload + stale-running recovery, `clearFinishedRuns` preserving active runs, idempotent kill/timeout/close races.
   - Flat settings compatibility, per-field inheritance, thread alias promotion, pruning, concurrent writes and dispatch isolation across conversations, workspaces, resume and compaction.
   - Long-poll wakeup, bounded timeout and cleanup, backlog draining, local config precedence, resume arguments, item timing, retry and recovery of locked snapshots, Markdown escaping, report generation, and polling-generation races.
   - End-to-end MCP JSON-RPC stdio flow: `initialize`, `resources/list`, `resources/read`, `tools/list` (`_meta` verification), `codex_start({})` monitor-only mode, `codex_start({ prompt, cwd })` → `app_get_state` incremental streaming → `codex_wait` final result, and `app_kill_run` live termination.
3. Installation tests use a checkout without `node_modules`, a temporary installation and an MCP handshake. The GitHub Actions matrix builds and tests on Windows, macOS and Ubuntu with Node 20.
4. Verify scope switches, independent changes and resets, and no horizontal overflow at 360, 520, 780 and 1024 px in light and dark themes. `npm run test:browser` also exercises delayed replies, host capabilities, selection and inner scroll in the built iframe using Playwright's Chromium driver. [Chromium driver](https://github.com/microsoft/playwright/blob/v1.58.2/packages/playwright-core/src/server/chromium/chromium.ts)
5. `node scripts/bench.mjs` reports uncompressed HTML size, post-GC heap delta for 50 runs × 200 events with 1 KiB command output, and p50/p95/max latency across 32 timestamped JSONL records through the stdio server.

### Local v2 release measurements before speed-tier support

The Windows verification run passed 84 unit/integration tests and 12 Chromium browser tests with zero failures and zero skips. Layout checks covered 360, 520, 780 and 1024 px in both themes. Platform-injected tests exercised all three discovery paths and POSIX signals. Native macOS and Ubuntu checks are configured in CI and remain unverified in this checkout.

| Measurement | Result |
| --- | --- |
| Standalone HTML | 457,587 → 325,459 bytes (446.86 → 317.83 KiB), saving 132,128 bytes or 28.87% |
| Retained V8 heap, 50 finished runs × 200 events | 12.27 MiB all-hot, 1.78 MiB tiered, 85.5% reduction |
| JSONL emission to MCP client over stdio, 32 samples | p50 1.08 ms, p95 1.76 ms, maximum 2.16 ms |

The original monitor already used Zod Mini alongside `app-with-deps`. In a minified UTF-8 probe containing only the SDK App and theme helpers, the prebundled entry occupied 327,418 bytes. The public entry occupied 451,674 bytes with the default locale catalog and 260,942 bytes with the two selected dictionaries. The production HTML measurement includes the dialogue UI, schema, CSS, template and demo.
