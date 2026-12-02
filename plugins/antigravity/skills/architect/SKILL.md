---
name: architect
description: Only when the user types /architect on or /architect off — turn pi-hub architect (delegation) mode on or off.
---

Call the `architect_mode` tool of the `pi-hub_pi-hub` MCP server with mode `on` or `off`, as the user wrote after /architect.
If the tool is not loaded yet (a deferred tool), load it first, then call it.
Report the mode only from the tool's answer. If the call did not happen or failed, say so and quote the error; never claim the mode changed without it.
On `off`, if the result lists `running_tasks`, ask the user whether to let them finish or `cancel` them.
