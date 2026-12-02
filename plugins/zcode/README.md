# pi-hub plugin for ZCode

Thin plugin: MCP server (runs `pi-hub-shim --client zcode`), Stop hook
(`pi-hub-shim hook stop --client zcode`), `/architect on|off`, `/workers`, `/connect`,
architect skill. No logic and no provider keys here — everything lives in the hub.

This folder is a template. `pi-hub init` builds the plugin into `~/.pi-hub/plugins/zcode` with
absolute paths to `node` and the shim (ZCode.app started from the Dock has no shell `PATH`),
adds the local marketplace `pi-hub-local` (`~/.pi-hub/plugins`), installs `pi-hub@pi-hub-local`
and turns it on for ZCode.app (`plugins.enabledPlugins` in `~/.zcode/cli/config.json`, a
`.bak` copy first; the CLI keeps its own list in `setting.json`). Run `pi-hub init` again after
moving `node` or the pi-hub repository; `pi-hub doctor` tells when it is needed.

Tool names in ZCode: `mcp__plugin_pi-hub_pi-hub__<tool>`. No tool permission step is needed.

## Worker questions

A worker asks with its `ask` tool; the task goes to `needs_input`. The architect learns it
three ways: `wait` returns the question at once, every pi-hub tool response carries the line
«ожидают ответа: …», and the Stop hook continues the turn once per question
(`{"decision":"block"}`). ZCode allows at most 3 such continuations in a row; the hook uses one
per question. The hook never blocks when the hub is down, the mode is `off` or the question
was already shown; its decisions are in `~/.pi-hub/logs/hooks.log`.

## Sessions

ZCode.app runs every session's MCP server under one process. The shim names its hook socket by
that process and the project, and the hub tells sessions of one project apart by the open
question. ZCode also starts MCP servers it never talks to; they leave no session in the hub.
