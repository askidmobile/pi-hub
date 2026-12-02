---
description: Connect this project to pi-hub (add it to the hub's allowed repositories){{#client claude-code,zcode}} so its tasks can go to Pi workers{{/client}}.
argument-hint: {{#client claude-code,zcode}}"[path]"{{/client}}{{#client codex}}[path]{{/client}}
---

Run `pi-hub repo add $ARGUMENTS` in the shell from the project root (no argument: the current folder) and show its output in one line. {{#client claude-code}}The client asks the user to allow the command; do not{{/client}}{{#client codex,zcode}}Do not{{/client}} edit `~/.pi-hub/config.yaml` yourself. On «хаб на ssh://…» tell the user to run `pi-hub repo add` on the build-box with the path of its clone.
