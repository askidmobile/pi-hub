---
description: Show pi-hub workers, take over an orphaned task (adopt <id>), or check the setup (doctor).
argument-hint: [adopt <id> | doctor]
---

- no args: call `status` of the `pi-hub` MCP server and show a short table: task, status, model, cost, minutes. For tasks in `needs_input` call `wait` with `timeout: 1` and show the question with its options. If `status` returns `project`, show it as a second table «другие сессии проекта»: task, client, status, text, and «владелец отключён» for `owner: "disconnected"`.
- `adopt <id>`: call `adopt` with that `task_id` and show the result in one line (or the hub's refusal as is). Then call `wait` with `timeout: 1` and show an open question, if any.
- `doctor`: run `pi-hub doctor` and show the checks (config, key, Pi, router, Codex profile and hook trust, shim, daemon; with a remote hub — ssh and the build-box checks).
