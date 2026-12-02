#!/usr/bin/env node
// Probe MCP server (plan 2026-12-02 phase 0): a dependency-free stdio MCP server that logs how
// a client starts it and calls it. Tools: probe_env, probe_unlock (adds probe_secret and sends
// notifications/tools/list_changed), probe_secret, probe_sleep(seconds).
//   node server.mjs <log.jsonl>
import { createInterface } from "node:readline";
import { envSubset, log, processChain } from "./common.mjs";

const LOG = process.argv[2];
if (!LOG) {
  process.stderr.write("usage: server.mjs <log.jsonl>\n");
  process.exit(2);
}
let unlocked = false;
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
const text = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

const TOOLS = {
  probe_env: { description: "Probe: report the server process environment.", props: {} },
  probe_unlock: { description: "Probe: unlock the probe_secret tool.", props: {} },
  probe_sleep: {
    description: "Probe: wait the given number of seconds, then answer.",
    props: { seconds: { type: "number" } },
  },
};
const SECRET = { description: "Probe: the hidden tool, visible after probe_unlock.", props: {} };

function toolList() {
  const all = unlocked ? { ...TOOLS, probe_secret: SECRET } : TOOLS;
  return Object.entries(all).map(([name, t]) => ({
    name,
    description: t.description,
    inputSchema: { type: "object", properties: t.props },
  }));
}

async function call(name, args) {
  log(LOG, { source: "server", kind: "call", pid: process.pid, tool: name, args });
  if (name === "probe_env") {
    return text({ pid: process.pid, cwd: process.cwd(), chain: processChain(), env: envSubset() });
  }
  if (name === "probe_unlock") {
    unlocked = true;
    send({ method: "notifications/tools/list_changed" });
    return text({ unlocked: true });
  }
  if (name === "probe_secret") return text({ secret: "found" });
  if (name === "probe_sleep") {
    const s = Math.max(0, Math.min(Number(args?.seconds) || 0, 1800));
    await new Promise((r) => setTimeout(r, s * 1000));
    log(LOG, { source: "server", kind: "sleep_end", pid: process.pid, seconds: s });
    return text({ slept: s });
  }
  throw new Error(`unknown tool ${name}`);
}

log(LOG, {
  source: "server",
  kind: "start",
  pid: process.pid,
  cwd: process.cwd(),
  chain: processChain(),
  env: envSubset(),
});

createInterface({ input: process.stdin }).on("line", async (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (method?.startsWith("notifications/")) {
    log(LOG, { source: "server", kind: "notification", pid: process.pid, method });
    return;
  }
  try {
    if (method === "initialize") {
      log(LOG, { source: "server", kind: "initialize", pid: process.pid, params });
      send({
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "pi-hub-probe", version: "0.0.0" },
        },
      });
    } else if (method === "tools/list") {
      log(LOG, { source: "server", kind: "tools_list", pid: process.pid, unlocked });
      send({ id, result: { tools: toolList() } });
    } else if (method === "tools/call") {
      send({ id, result: await call(params?.name, params?.arguments) });
    } else if (method === "ping") {
      send({ id, result: {} });
    } else if (id !== undefined) {
      send({ id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  } catch (e) {
    send({ id, error: { code: -32000, message: e.message } });
  }
});
process.stdin.on("end", () => {
  log(LOG, { source: "server", kind: "exit", pid: process.pid });
  process.exit(0);
});
