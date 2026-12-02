---
name: connect
description: Only when the user types /connect — connect a project to pi-hub (add it to the hub's allowed repositories).
---

Run `pi-hub repo add <path>` in the shell from the project root (the path the user gave after /connect; none: the workspace folder) and show its output in one line. Do not edit `~/.pi-hub/config.yaml` yourself. On «хаб на ssh://…» tell the user to run `pi-hub repo add` on the build-box with the path of its clone.
