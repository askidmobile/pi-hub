---
{{#client antigravity}}
name: connect
description: Only when the user types /connect — connect a project to pi-hub (add it to the hub's allowed repositories).
{{/client}}
{{#client claude-code,codex,zcode}}
description: Connect this project to pi-hub (add it to the hub's allowed repositories){{#client claude-code,zcode}} so its tasks can go to Pi workers{{/client}}.
argument-hint: {{#client claude-code,zcode}}"[path]"{{/client}}{{#client codex}}[path]{{/client}}
{{/client}}
---

Run `pi-hub repo add {{#client antigravity}}<path>{{/client}}{{#client claude-code,codex,zcode}}$ARGUMENTS{{/client}}` in the shell from the project root ({{#client antigravity}}the path the user gave after /connect; none: the workspace folder{{/client}}{{#client claude-code,codex,zcode}}no argument: the current folder{{/client}}) and show its output in one line. {{#client claude-code}}The client asks the user to allow the command; do not{{/client}}{{#client codex,zcode,antigravity}}Do not{{/client}} edit `~/.pi-hub/config.yaml` yourself. On «хаб на ssh://…» tell the user to run `pi-hub repo add` on the build-box with the path of its clone.
