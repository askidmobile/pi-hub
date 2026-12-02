---
{{#client antigravity}}
name: architect
description: Only when the user types /architect on or /architect off — turn pi-hub architect (delegation) mode on or off.
{{/client}}
{{#client claude-code,codex,zcode}}
description: Turn pi-hub architect (delegation) mode on or off{{#client claude-code,zcode}} for this session{{/client}}.
argument-hint: on|off
{{/client}}
---

Call the `architect_mode` tool of the `{{MCP_SERVER}}` MCP server with mode {{#client antigravity}}`on` or `off`, as the user wrote after /architect{{/client}}{{#client claude-code,codex,zcode}}`$ARGUMENTS`{{/client}}.
If the tool is not loaded yet (a deferred tool), load it first, then call it.
Report the mode only from the tool's answer. If the call did not happen or failed, say so and quote the error; never claim the mode changed without it.
{{#client claude-code,zcode,antigravity}}
On `off`, if the result lists `running_tasks`, ask the user whether to let them finish or `cancel` them.
{{/client}}
