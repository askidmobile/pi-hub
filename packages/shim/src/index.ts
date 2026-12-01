#!/usr/bin/env node
/**
 * pi-hub-shim entry. `pi-hub-shim hook stop` is the Stop hook of the platform plugins
 * (stage 2 plan PD-102); `--relay`, `--version`, `doctor`, `status` are the build-box end of a
 * remote hub (stage 4 FR-308, FR-323); anything else is the stdio MCP pipe to the hub. The
 * hook path loads neither the MCP SDK nor zod: it must answer within 100 ms.
 */
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "hook") {
  const { runHook } = await import("./hook.js");
  await runHook(rest[0]);
} else if (cmd === "--relay") {
  const { runRelay } = await import("./relay.js");
  await runRelay();
} else if (cmd === "--version") {
  const { printVersion } = await import("./relay.js");
  printVersion();
} else if (cmd === "doctor" || cmd === "status") {
  const { runHubCli } = await import("./relay.js");
  runHubCli([cmd, ...rest]);
} else {
  await import("./mcp.js");
}
