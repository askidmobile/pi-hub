---
description: Show this session's pi-hub workers and their questions, take over an orphaned task (adopt), or check the setup (doctor).
argument-hint: "[adopt <task_id> | doctor]"
---

- no args: call `status` of the `pi-hub` MCP server and show a short table: task, status, model, cost, minutes. For tasks in `needs_input` call `wait` with `timeout: 1` and show the question with its options under the table. If `status` returns `project`, show it as a second table «другие сессии проекта»: task, client, status, text, and «владелец отключён» for `owner: "disconnected"`.
- `adopt <task_id>`: call `adopt` with that `task_id` and show the result in one line (or the hub's refusal as is). Then call `wait` with `timeout: 1` and show an open question, if any.
- `doctor`: run `pi-hub doctor` in the shell and show its output as is.
