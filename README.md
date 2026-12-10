# Codex Bridge 2.0

An Antigravity plugin for following Gemini’s work with the local Codex CLI. Open **Codex Live** to see which conversations are running, read a prompt and its reply together, and follow a resumed thread across turns and windows.

Codex Bridge 把 Gemini 派给本机 Codex 的任务按**工作区 → 对话 → 轮次**整理。每轮保留提示词、执行过程、文件改动和 GPT 回复。侧边栏和全局视图共享同一份历史，顶端的 **运行中 (N)** 显示各个项目的实时进度。

## Install · 安装

From a checkout or extracted release, run the command for your OS. You need Node.js 20+, Antigravity, and a configured Codex CLI. The repository includes the standalone UI. A fresh checkout installs directly without `npm install`.

| Platform | Command from the project directory |
| --- | --- |
| Windows PowerShell | `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1` |
| macOS | `sh ./install.sh` |
| Ubuntu / Linux | `sh ./install.sh` |

Enable **Codex Live Bridge** in Antigravity’s plugin settings, then ask Gemini to open **Codex Live** or delegate a review. Opening the monitor with `codex_start({})` loads history without starting Codex.

安装器默认写入 `~/.gemini/config/plugins/codex-bridge/`。在 Antigravity 的插件设置启用 **Codex Live Bridge** 后，可以让 Gemini「打开 Codex Live」或「请 Codex 只读审查当前项目」。若 Codex 安装在自定义位置，将 `CODEX_CLI_PATH` 设为可执行文件的绝对路径。

| Installer option | Effect |
| --- | --- |
| `--target <dir>` | Use a dedicated plugin directory. |
| `--no-build` | Install the checked-in `dist/ui.html`. |
| `--build` | Force a local build using dependencies installed by `npm ci`. |
| `--uninstall` | Remove installed plugin files from the target. The installer prints the recovery directory for archived files. |

Both platform wrappers pass options through to `node scripts/install-plugin.mjs`. Upgrades preserve replaced files in a sibling backup directory. The installer operates on the plugin installation. Run history and model preferences live in Antigravity’s separate plugin data directory.

## Conversations · 并发与续接

**运行中 (N)** pins active conversations across workspaces with their project, current action, and elapsed time. Use the workspace filter to narrow the project list. Open a conversation to read its turns from oldest to newest. Each **Gemini → GPT** prompt sits above the execution rail and reply. An open command shows its original invocation, output, exit code and observed duration.

Gemini 调用 `codex_start` 时，`conversation_title` 描述当前讨论的主题，`title` 描述本轮任务。有稳定的宿主会话 ID 时传入 `conversation_id`。同一工作区、同一会话 ID 的任务会归入一个对话。通过 `resume_thread_id` 建立的续接关系也会合并，即使沿途换了 Codex 线程 ID。

```json
{
  "conversation_id": "release-review",
  "conversation_title": "Review the release",
  "title": "Verify the installer",
  "cwd": "/work/example",
  "prompt": "Review the installer and run its existing tests.",
  "mode": "review"
}
```

1. `codex_start` returns `structuredContent.activeRunId`. Pass that bridge ID to `codex_wait({ run_id })`. A 120-second checkpoint returns progress on long tasks. Continue waiting on the same run.
2. To continue the **Codex conversation**, pass the previous result’s `run.threadId` as `resume_thread_id`, with the same working directory and a new prompt. Each dispatch gets its own bridge run ID.
3. **外部 CLI** marks read-only activity from local root Codex CLI sessions. Stop an external run in its terminal. The monitor can stop bridge processes owned by its server.

## Dialogue controls · 面板操作

- Short prompts appear in full. Long prompts display six complete lines and an expansion control. The rail opens while a turn runs. Click a completed rail to review commands, reasoning and changed files.
- 按 `/` 搜索执行记录与消息，`Esc` 退出搜索。按 `j`、`k` 切换对话。筛选器显示命令、对话、改动与错误的条数。向上翻阅时，可从实时步骤栏跳回最新位置。
- **复制指令** copies that turn’s prompt. **复制 resume** copies its resume command. **导出 Markdown** copies the entire loaded conversation, including commands, output and replies.
- 宿主支持时，点击文件可在 Antigravity 中打开，**附加到对话** 可将本轮摘要传给下一次 Gemini 对话。外部或其他窗口拥有的任务会显示只读状态。

## Context window and compaction · 上下文窗口与压缩

Codex Live shows the latest token count against the thread’s effective context window. Hover over the meter for remaining tokens, source and compaction count. Native rollout or app-server measurements take precedence. When only turn usage is available, the bridge labels the estimate `(est.)`.

| Context used · 已用比例 | Gemini and Codex Live · 提醒与操作 |
| --- | --- |
| <70% | Normal · 正常，可继续使用同一线程。 |
| ≥70% | `CONTEXT_WARNING` · 建议在下一次长任务前压缩。 |
| ≥85% | `CONTEXT_CRITICAL` · 优先压缩，再续接当前线程。 |

Gemini sees the advisory in `codex_wait`, `codex_status` and resumed `codex_start` results. Call `codex_compact({"thread_id":"<threadId>"})` or pass a `run_id` that identifies the thread. After compaction completes, use that same thread ID in `resume_thread_id`. To start asynchronously, pass `wait_timeout_ms: 0` and call `codex_wait` on the returned bridge run ID.

在 Codex Live 中选中会话，点击 **压缩上下文** 即可通过面板专用工具 `app_compact_thread` 执行原生压缩。面板会新增一轮压缩记录，有统计时显示前后占用及释放的 token。运行中的线程须先结束当前轮次，已结束的外部 CLI 线程也可压缩。达到提醒阈值且宿主支持时，**提醒 Gemini** 可将占用比例、线程 ID 和压缩指令附加到下一次 Gemini 对话。

## Model, reasoning effort and speed · 模型、思考强度与速度

The top-bar pill previews the next dispatch, for example **gpt-6.2-astra · ultra · 快速**. Open it to choose the model, reasoning effort, speed and policy. Changes apply to future dispatches across windows. Each turn header, running conversation and sidebar row shows its own recorded settings. Markdown exports include the speed for each turn. Older runs and external CLI sessions that did not report a tier show **速度未记录**.

| Speed | MCP `service_tier` | Meaning |
| --- | --- | --- |
| 自动 | `auto` or omitted | Resolve from policy and local configuration. |
| 标准 | `default` (alias `standard`) | Standard speed, including when the local CLI is configured for a faster tier. |
| 快速 | `priority` (alias `fast`) | Faster responses with increased usage. Hover over the choice for the model’s description. |
| 超快 | `ultrafast` | Fastest available response tier for latency-sensitive work on supported models. |

| Policy | How dispatch resolves explicit Gemini arguments |
| --- | --- |
| 强制锁定 · Enforce | Each non-auto panel setting overrides the corresponding request. |
| 上限约束 · Cap | Pin a chosen model and cap effort and speed independently. Slower requests stay at their requested tier. |
| 仅作默认 · Default | Explicit arguments take priority. The panel supplies omitted values. |

例如，`codex_start` 可以传入 `{"prompt":"Review the patch","service_tier":"fast"}`。开始和等待结果都会给出 `speed=priority` 或策略实际选定的档位。自动速度先采用本机 `$CODEX_HOME/config.toml` 的顶层 `service_tier`，未配置时采用标准速度。可用档位来自同目录的 `models_cache.json`，缺少目录时使用内置模型列表。模型不支持的速度按钮会禁用；若调用请求超出能力，会调低到模型支持的最近档位，例如 Terra 的超快会降到快速。**恢复自动** 会重置模型、强度与速度。审查模式始终使用只读沙箱。

## Development · 开发与验证

```sh
npm ci
npm run build
npm test
npx --no-install playwright-core install chromium
npm run test:browser
node scripts/bench.mjs
```

The test launcher creates a fresh working directory, home, Codex configuration, and plugin data under `os.tmpdir()`. The integration suite uses a fixture CLI and isolated MCP servers. Set `BROWSER_EXECUTABLE` to use an installed Chromium browser. Linux CI uses Playwright’s `install --with-deps chromium`.

For a focused run, `node scripts/test.mjs --keep-sandbox "--test-name-pattern=policies resolve speed"` runs matching tests and keeps the suite directory for inspection. Individual tests that clean up their own fixtures still do so.

Open `dist/ui.html` in a browser and append `?demo=1&theme=light` or `?demo=1&theme=dark` to its address. The standalone preview includes three workspaces, two active conversations, and a working settings drawer. The benchmark reports uncompressed bundle bytes, retained V8 heap for 10,000 events and end-to-end JSONL → MCP stdio latency.

The installed server is pure CommonJS and uses Node built-ins. Development dependencies build and test the single-file MCP App. See the runtime contracts and upstream implementation notes in [SPEC.md](SPEC.md). Project code is [MIT licensed](LICENSE). Licenses for the bundled SDK and its dependencies are included in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
