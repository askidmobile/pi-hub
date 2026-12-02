// Shared helpers of the client probe (plan 2026-12-02 phase 0, PD-C06): process chain, env
// subset and the JSONL log the probe-client script reads back.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

/** Ancestors of `pid` up to launchd: [{ pid, ppid, command }], nearest first. */
export function processChain(pid = process.pid, max = 12) {
  const chain = [];
  for (let p = pid; p > 1 && chain.length < max; ) {
    let out = "";
    try {
      out = execFileSync("ps", ["-o", "ppid=,command=", "-p", String(p)], { encoding: "utf8" });
    } catch {
      break;
    }
    const m = out.trim().match(/^(\d+)\s+(.*)$/);
    if (!m) break;
    const ppid = Number(m[1]);
    chain.push({ pid: p, ppid, command: m[2].slice(0, 160) });
    p = ppid;
  }
  return chain;
}

const ENV_KEYS =
  /^(PATH|HOME|SHELL|PWD|TERM_PROGRAM|PI_HUB_.*|ZCODE_.*|CLAUDE_.*|PLUGIN_.*|ANTIGRAVITY.*|GEMINI.*)$/;

/** Environment keys that matter for the plugin; values of secrets are never logged. */
export function envSubset() {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!ENV_KEYS.test(k)) continue;
    out[k] = /KEY|TOKEN|SECRET|PASSWORD/i.test(k) ? "<set>" : v;
  }
  return out;
}

export function log(file, record) {
  appendFileSync(file, `${JSON.stringify({ time: new Date().toISOString(), ...record })}\n`);
}
