# pi-hub plugin for Antigravity

Thin plugin for `agy`, Antigravity.app and Antigravity IDE: MCP server `pi-hub_pi-hub`
(runs `pi-hub-shim --client antigravity`), Stop hook (`pi-hub-shim hook stop --client
antigravity`), the rule `pi-hub` (how to delegate, applied when architect mode is on) and the
skills `/architect on|off`, `/workers`, `/connect`. No logic and no provider keys here —
everything lives in the hub.

This folder is a template. `pi-hub init` builds the plugin into
`~/.pi-hub/plugins/antigravity` with absolute paths to `node` and the shim (apps started from
the Dock have no shell `PATH`), installs it with `agy plugin install` and adds the rule
`mcp(pi-hub_pi-hub/*)` to `permissions.allow` in `~/.gemini/antigravity-cli/settings.json`
(a `.bak` copy first): without it `agy -p` refuses MCP calls. Run `pi-hub init` again after
moving `node` or the pi-hub repository; `pi-hub doctor` tells when it is needed.

The plugin has no PreToolUse hook: Antigravity reads an answer `{}` as «deny».

## Worker questions

`wait` returns the question at once, every pi-hub tool response carries the line
«ожидают ответа: …», and the Stop hook continues the turn once per question
(`{"decision":"continue"}`). Decisions are in `~/.pi-hub/logs/hooks.log`.

## Projects

Antigravity starts the MCP server in the plugin folder, so the session has no project: pass
`repo` to `start` and to `status` (the board of that project). The apps run every
conversation's server under one process; the hub tells them apart by the hook's project and
the open question.
