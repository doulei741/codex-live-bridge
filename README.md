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

## Send directly to GPT · 直接向 GPT 发送指令

Type in the **Codex Live** bottom composer. **Enter** sends and **Shift+Enter** inserts a line break. On an idle persistent thread, **发送** continues that thread using its current scoped settings. With no thread selected it starts a conversation in the selected workspace.

在 **Codex Live** 底部输入指令，按 **Enter** 发送，按 **Shift+Enter** 换行。空闲时会按当前生效的配置续接原线程，未选中对话时会在当前工作区新建对话。直接发送的轮次标记为 **用户 → GPT**。

| While a turn runs · 运行期间 | What happens · 发送方式 |
| --- | --- |
| **实时插话** | Send guidance to the active turn through `turn/steer`. The dialogue and Markdown export show the acknowledged message. 补充指令直接送入本轮，确认后显示为 **用户实时插话 → GPT**。 |
| **本轮后排队** | Send follow-ups in order after successful completion. Cancel any pending message with **取消**. 当前轮次成功结束后逐条发送，执行前可取消。压缩中或使用 `exec` 时只可排队。 |
| **外部执行中** | Wait for the external CLI or owning window to finish. 外部 CLI 或其他窗口执行期间，输入栏只读。 |

Each thread holds up to 10 pending messages in the owning server's memory. Failure, cancellation or timeout pauses delivery. Use **取回** to move a pending message back into the composer for editing, or cancel it before continuing. Restarting the server clears the queue.

每个线程最多排队 10 条，保存在当前后台进程的内存中。失败、中止或超时后，待发消息保留在队列中。点击 **取回** 可移回输入栏编辑后手动发送，也可以取消。重启服务会清空队列。若升级后输入栏提示后台尚未重连，请先等待现有任务结束，再重连插件。

Native Codex runs use `codex app-server` over stdio. Set `CODEX_BRIDGE_TRANSPORT=exec` for the legacy CLI. The app uses `app_send_message` and `app_cancel_queued`. Gemini sees accepted steering in `codex_wait` and `codex_status` under `User mid-turn guidance`. The next matching dispatch reports recent direct turns in `Note [USER_TURNS]`.

默认通过 `codex app-server` 的 `turn/steer` 实时插话。旧版 CLI 可设置 `CODEX_BRIDGE_TRANSPORT=exec`。面板通过 `app_send_message` 发送，通过 `app_cancel_queued` 取消排队。Gemini 等待或查询进度时能看到实时指令，下次派发时能看到同一线程或工作区内同一对话的直接操作摘要。

## Dialogue controls & live quota · 面板体验与实时额度

- **ChatGPT / Codex Desktop layout**: Each turn shows a right-aligned **Gemini / 你** prompt bubble and a left-aligned **GPT · Codex** Markdown reply (with headings, lists, blockquotes, horizontal rules, copyable fenced code, and GFM tables) plus an **已编辑 N 个文件** card.
- **Instant all-turn hydration & lazy steps**: Opening a multi-turn thread loads every turn’s prompt, reply, edited files, and steered messages immediately in one snapshot (`threadTurns`). Execution steps stay collapsed as a compact `思考中 / 思考了 Xs` pill by default and stream/load lazily only when expanded, searched, filtered, or exported—keeping browser memory low even on long sessions.
- **Real-time quota (`剩余额度`)**: Click the top-bar **额度 XX%** ring pill to inspect remaining quota windows (`5 小时窗口`, `7 天周额度`), exact reset countdowns, and credits. Updates piggyback on live `app-server` notifications (`account/rateLimits/updated`) and local rollout `token_count.rate_limits` with zero background polling; click **刷新额度** (`app_refresh_quota`) to fetch a fresh snapshot on demand.
- 按 `/` 搜索执行记录与消息，`Esc` 退出搜索。按 `j`、`k` 切换对话。点击 **复制回复 / 复制 / 复制 resume / 导出 Markdown / 附加到对话** 或点击文件卡片的 **打开** 即可在 Antigravity 中查看改动。

## Reuse, compaction and handoff · 续接、压缩与交接

For edits, tests and follow-up fixes on **one task**, reuse `run.threadId` as `resume_thread_id`. Keeping the prompt prefix stable helps Codex reuse cached input. If you start fresh in the same workspace and `conversation_id`, `Tip [THREAD_REUSE]` and `structuredContent.reusableThread` can point to a healthy idle thread. The new run proceeds as requested.

**同一任务**的修改、测试和返工默认沿用原线程。将上一轮的 `run.threadId` 传给 `resume_thread_id`，保持提示词前缀稳定，有助于命中缓存。在同一工作区和 `conversation_id` 下另开线程时，`Tip [THREAD_REUSE]` 会提示可用的健康空闲线程。可从 `structuredContent.reusableThread.threadId` 取出 ID，当前新任务照常启动。

Codex Live shows context occupancy, the latest turn’s cached share of input tokens and the number of compactions. For example, **缓存 96%** means 96% of that turn’s input came from cache. The meter uses native rollout or app-server measurements when available. Hover for remaining tokens and source. The bridge marks estimates with `(est.)` in text summaries.

上下文栏分别显示窗口占用、本轮输入的缓存命中率和压缩次数。**缓存 96%** 表示本轮 96% 的输入 token 命中缓存。缺少有效计数时省略缓存比例。悬停可查看剩余 token 和数据来源。

| Context used · 已用比例 | Gemini and Codex Live · 提醒与操作 |
| --- | --- |
| <70% | Resume the same thread · 继续原线程。 |
| ≥70% | `CONTEXT_WARNING` · Compact before the next large step · 建议压缩，再续接。 |
| ≥85% | `CONTEXT_CRITICAL` · Prioritize compaction · 即将占满，优先压缩。 |
| ≥70% after 2+ compactions, or ≥65% immediately after compaction | `CONTEXT_HANDOFF_RECOMMENDED` · Start fresh with a summary · 已压缩至少两次又达到 70%，或刚压缩完仍达到 65%，建议交接换新。 |

**Handoff takes priority.** When prompted to hand off or switching tasks, start a fresh thread with a concise summary and omit `resume_thread_id`. **复制交接** copies a Markdown draft with the workspace, prior thread ID, context, changed files, recent turns and an answer excerpt. Check the draft and add constraints, remaining work and verification results before pasting.

**交接建议优先。** 出现「建议交接换新」或切换到无关任务时，点击 **复制交接** 获取 Markdown 草稿，核对已完成的修改和关键文件，补充约束、剩余工作和验证结果。用摘要开启新线程，省略 `resume_thread_id`。宿主支持时，**提醒交接换新** 可把交接要求附加到下一次 Gemini 对话。

Gemini receives advisories in `codex_wait`, per-run `codex_status`, resumed `codex_start` and completed `codex_compact` results. To compact an idle thread, call `codex_compact({"thread_id":"<threadId>"})` or pass its `run_id`. For asynchronous compaction, pass `wait_timeout_ms: 0` and call `codex_wait` on the returned bridge run ID. Check the result before resuming.

当前轮次结束后，点击 **压缩上下文** 可通过 `app_compact_thread` 执行原生压缩，已结束的外部 CLI 线程也可压缩。面板会新增一轮记录，有统计时显示前后占用及释放的 token。压缩后如无交接建议，可用原线程 ID 续接。宿主支持时，**提醒 Gemini** 可附加占用比例、线程 ID 和压缩指令。

## Model, reasoning effort and speed · 模型、思考强度与速度

The top-bar pill previews the next dispatch for the selected conversation, the filtered workspace when idle, or the global defaults. Open it to edit **Global → Workspace → Conversation** settings. Model, reasoning effort, speed and policy each inherit independently. For example, set a workspace to **快速** and one conversation to **high** effort. That conversation inherits the workspace speed, and other conversations keep their own effort settings.

Choose **继承** to follow future changes to a parent field. Choosing **自动** explicitly lets the ordinary dispatch rules decide that field, even if the parent locked it. **恢复继承** clears the selected conversation or workspace override. **恢复自动** restores the global automatic choices and Enforce policy. Changes apply to future dispatches across windows. Each turn keeps its original settings, including its recorded speed in Markdown exports. Older turns without a speed show **速度未记录**.

点击顶栏预览，在 **全局默认 → 当前工作区 → 当前对话** 中选择作用范围。模型、思考强度、速度、策略逐项继承。例如工作区设为「快速」，某个对话只把强度设为 `high`，该对话就会沿用工作区的速度。侧栏标记提示哪些工作区和对话有独立配置。打开面板后切换对话，可直接查看新目标的配置。

选择 **继承** 会跟随上级的后续调整。选择 **自动** 会让该项按调用参数和本机配置决定，即使上级锁定了这一项也生效。**恢复继承** 清除当前对话或工作区的独立配置，**恢复自动** 将全局模型、强度和速度设为自动，策略恢复为强制锁定。修改只影响之后的派发，已运行的轮次保留原有记录。

The bridge uses the full workspace path and stable `conversation_id`, falling back to the Codex thread ID. Resuming with `resume_thread_id` or compacting a thread reuses its latest persistent workspace and conversation when omitted. The start and wait results identify the applied workspace or conversation policy. Existing flat `settings.json` files continue to supply the global defaults.

派发时请提供工作目录和稳定的 `conversation_id`。同名工作区按完整路径区分，缺少会话标识时可按 Codex 线程 ID 保存配置。续接和压缩会补用该线程最近一次持久化的工作目录与会话标识，并应用当前策略。旧版 `settings.json` 的配置继续作为全局默认值。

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

例如，`codex_start` 可以传入 `{"prompt":"Review the patch","service_tier":"fast"}`。开始和等待结果都会给出 `speed=priority` 或策略实际选定的档位。自动速度先采用本机 `$CODEX_HOME/config.toml` 的顶层 `service_tier`，未配置时采用标准速度。可用档位来自同目录的 `models_cache.json`，缺少目录时使用内置模型列表。模型不支持的速度按钮会禁用。若调用请求超出能力，会调低到模型支持的最近档位，例如 Terra 的超快会降到快速。审查模式始终使用只读沙箱。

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

Open `dist/ui.html` in a browser and append `?demo=1&theme=light` or `?demo=1&theme=dark` to its address. Compare the **roadshow-ppt** workspace speed and **检查轨迹回放** conversation model and effort with the global defaults. Demo changes stay in memory. 在演示页面切换对话，观察顶栏和面板的预览，再试用「恢复继承」。刷新页面即可恢复示例配置。

The benchmark reports uncompressed bundle bytes, retained V8 heap for 10,000 events and end-to-end JSONL → MCP stdio latency.

The installed server is pure CommonJS and uses Node built-ins. Development dependencies build and test the single-file MCP App. See the runtime contracts and upstream implementation notes in [SPEC.md](SPEC.md). Project code is [MIT licensed](LICENSE). Licenses for the bundled SDK and its dependencies are included in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
