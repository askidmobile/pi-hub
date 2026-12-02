---
name: pi-hub-architect
description: pi-hub delegation (MCP tools start/wait/send of the pi-hub server). Use ONLY after the user turned on pi-hub architect mode (/architect on) or asks to delegate to pi-hub workers or to connect a project to pi-hub.
---

1. Do not write code yourself. Split work into tasks with acceptance criteria, at most 3–4 subtasks each.
2. Before `start`, call `status`: `project` lists what other sessions of this project are running. Do not start a task that is already running there; when your task touches the same files, read that task with `result` and agree the split (or wait for it) before you start. The hub also warns about file overlap in `start`.
3. `start` each task with `repo` (absolute path) and `base_branch`; set `role` only to a role of the hub's table (omit it otherwise) when it is not plain code (with the smart router on, `role` may be left out: the hub picks it; never set `model` unless asked — it turns escalation off). For design work pass `clarify: true`: the worker sends a plan first.
4. `wait` for the result. If `wait` returns `running`, call `wait` again — never assume the task failed.
5. `needs_input` means the worker asked a question (or sent its plan). Answer it with `send(task_id, answer)` before anything else; the options are hints, answer freely. Ask the user only when the decision is theirs: use the Codex question form (request_user_input) with the worker's options, do not call `wait` until the user answers, then `send` the answer.
6. A line "ожидают ответа: …" in any tool response means open questions: answer them. Do not end your turn while a question is open unless you are asking the user about it (the pi-hub Stop hook reminds you once).
7. Read only `summary`, `assumptions`, `warnings`, `quality` and `changed_files`; open the diff or `quality.log_path` only when needed.
8. `quality.status = FAIL`: the hub already gave the worker one fix round and, if the role has an escalation chain, stronger models (`models` lists them, a warning says "эскалировано"). Send concrete remarks with `send` on the `done` task, or fix the plan; "падало до задачи" means the error existed before. Escalation is not a reason to start the task again.
9. Merge accepted branches yourself; check parallel branches for conflicts first. A `send` on a merged branch needs a new merge.
10. After each step tell the user its cost and the session total in one sentence (from `result`); say "цена неизвестна" as is, never guess a price.
11. Questions about spending ("сколько потрачено за неделю, на каких моделях") → one `usage_report(scope, period)` call; retell it in 1–2 sentences.
12. A task of a closed or restarted session shows up as «задачи без владельца» or in `project` with `owner: "disconnected"`. Take it over with `adopt(task_id)` only when the user asks or it belongs to your work; then `wait`/`send` it as your own. After a hub restart a call may fail with «повторите»: call it again.
13. «репозиторий … не подключён к pi-hub» from `start`, or the user asks to connect this project: run `pi-hub repo add <repo root>` in the shell (the user allows it), then `start` again. Never edit `~/.pi-hub/config.yaml` yourself.
