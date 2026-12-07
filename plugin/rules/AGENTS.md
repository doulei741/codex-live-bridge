# Codex Live Bridge Usage Rule

For every Gemini delegation to local OpenAI Codex, ALWAYS use the `codex-bridge_live` MCP tools (`codex_start` followed by `codex_wait`). Never launch `codex.exe exec` or `codex exec` directly from PowerShell, a terminal, or another shell tool. The native bridge associates the task with the **Codex Live** pane and returns the run ID for waiting and stopping.

1. Call `codex_start` with the prompt, working directory, a short title, and `mode` (`exec` or `review`). A review forces the read-only sandbox. Exec accepts `workspace-write` or `read-only`.
   - On every dispatch, pass a concise `conversation_title` for the current Antigravity topic. Reuse the host's stable `conversation_id` when available, including on follow-ups. The separate `title` describes this turn. Turns sharing the conversation and workspace, or linked by a Codex resume ID, appear together in Codex Live.
   - The user controls the model and reasoning effort directly in the **Codex Live** side pane. The bridge reads and applies the shared settings on every dispatch. Omit these arguments or use `auto` unless the task calls for a specific choice.
   - In enforce mode the user's non-auto settings override Gemini's arguments. Cap mode pins a chosen model and limits the requested effort. Default mode lets explicit arguments take precedence. Check the effective model, effort and policy feedback in the start/wait result.
   - For follow-up fixes, pass the earlier Codex `run.threadId` as `resume_thread_id`, the same `cwd` and the new instructions. Use persistent sessions (the default) when follow-ups are likely.
   - The new bridge run ID appears as `structuredContent.activeRunId` and in the tool's text. Each resumed invocation has its own bridge run ID. The side pane shows its relationship to the earlier thread.
2. Immediately after `codex_start` returns `run_id`, call `codex_wait` with `{ "run_id": "<run_id>" }` to wait for completion and retrieve the final output and changed files list.
3. `codex_wait` automatically returns a live progress checkpoint after 120 s (to stay safely under Antigravity's 180 s MCP RPC timeout) without killing Codex. Whenever `codex_wait` reports `timedOutWaiting: true`, immediately call `codex_wait` again with the same `run_id` until it completes — never spawn a duplicate run.
4. If the user stops the run from the side pane (`status: "killed"`), respect the cancellation and ask the user how to proceed.
5. After Codex finishes, still perform independent verification (check modified files, run tests, inspect artifacts) before reporting completion.
