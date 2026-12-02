---

description: Turn pi-hub architect (delegation) mode on or off.
argument-hint: on|off
---

Call the `architect_mode` tool of the `pi-hub` MCP server with mode `$ARGUMENTS`.
If the tool is not loaded yet (a deferred tool), load it first, then call it.
Report the mode only from the tool's answer. If the call did not happen or failed, say so and quote the error; never claim the mode changed without it.
