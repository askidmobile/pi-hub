---
{{#client antigravity}}
name: workers
description: Only when the user types /workers — show this session's pi-hub workers and their questions, take over an orphaned task (/workers adopt <task_id>), or check the setup (/workers doctor).
{{/client}}
{{#client claude-code,zcode}}
description: Show this session's pi-hub workers and their questions, take over an orphaned task (adopt), or check the setup (doctor).
argument-hint: "[adopt <task_id> | doctor]"
{{/client}}
{{#client codex}}
description: Show pi-hub workers, take over an orphaned task (adopt <id>), or check the setup (doctor).
argument-hint: [adopt <id> | doctor]
{{/client}}
---

- no args: call `status` of the `{{MCP_SERVER}}` MCP server and show a short table: task, status, model, cost, minutes. For tasks in `needs_input` call `wait` with `timeout: 1` and show the question with its options{{#client claude-code,zcode,antigravity}} under the table{{/client}}. If `status` returns `project`, show it as a second table «другие сессии проекта»: task, client, status, text, and «владелец отключён» for `owner: "disconnected"`.
- `adopt {{#client claude-code,zcode,antigravity}}<task_id>{{/client}}{{#client codex}}<id>{{/client}}`: call `adopt` with that `task_id` and show the result in one line (or the hub's refusal as is). Then call `wait` with `timeout: 1` and show an open question, if any.
{{#client claude-code,zcode,antigravity}}
- `doctor`: run `pi-hub doctor` in the shell and show its output as is.
{{/client}}
{{#client codex}}
- `doctor`: run `pi-hub doctor` and show the checks (config, key, Pi, router, Codex profile and hook trust, shim, daemon; with a remote hub — ssh and the build-box checks).
{{/client}}
