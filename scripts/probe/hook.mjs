#!/usr/bin/env node
// Probe hook (plan 2026-12-02 phase 0): logs every hook event with its stdin, process chain and
// env. On the turn-end event it asks the agent to continue once per session, in the client's
// format, so the probe sees whether continuation works.
//   node hook.mjs <antigravity|zcode> <event> <log.jsonl>
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envSubset, log, processChain } from "./common.mjs";

const [client, event, LOG] = process.argv.slice(2);
const started = Date.now();
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  raw += c;
});
process.stdin.on("end", finish);
setTimeout(finish, 1500); // a client that never closes stdin

let done = false;
function finish() {
  if (done) return;
  done = true;
  let input = null;
  try {
    input = raw.trim() ? JSON.parse(raw) : null;
  } catch {
    input = { unparsed: raw.slice(0, 2000) };
  }
  let output = client === "antigravity" ? "{}" : "";
  if (client === "antigravity" && event === "PreToolUse") {
    // Antigravity reads "{}" as deny. Allow the probe server's calls; answer nothing for other
    // tools to see whether an empty answer keeps the client's own permission rules.
    const call = input?.toolCall;
    output =
      call?.name === "call_mcp_tool" && /_probe$/.test(call.args?.ServerName ?? "")
        ? JSON.stringify({
            decision: "allow",
            permissionOverrides: [`mcp(${call.args.ServerName}/${call.args.ToolName})`],
          })
        : "";
  }
  if (event === "Stop") {
    const session = input?.conversationId ?? input?.session_id ?? "unknown";
    const marker = join(tmpdir(), `pi-hub-probe-stop-${session}`);
    if (!existsSync(marker)) {
      writeFileSync(marker, "");
      const reason = "PROBE: reply with the single word PINEAPPLE and stop.";
      output = JSON.stringify(
        client === "antigravity" ? { decision: "continue", reason } : { decision: "block", reason },
      );
    }
  }
  log(LOG, {
    source: "hook",
    event,
    pid: process.pid,
    cwd: process.cwd(),
    input,
    output,
    chain: processChain(),
    env: envSubset(),
    ms: Date.now() - started,
  });
  process.stdout.write(output, () => process.exit(0));
}
