#!/usr/bin/env node
/**
 * Client probe (plan 2026-12-02-clients-antigravity-zcode, phase 0, PD-C06, spec FR-C18).
 * Installs a throwaway plugin `pi-hub-probe` (probe MCP server + probe hook on every event) into
 * Antigravity or ZCode, runs one headless turn (or waits for a turn in the desktop app), reads
 * the log back and prints the phase-0 checks. Run again after a client update.
 *
 *   node scripts/probe-client.ts <antigravity|zcode> [--app] [--keep] [--sleep <s>]
 *
 * --app    do not run the CLI: print what to type in the desktop app and wait for the log.
 * --keep   leave the plugin installed (for more manual turns); `--uninstall` removes it.
 * --sleep  seconds for probe_sleep (default 200: above Antigravity's 180 s default call timeout).
 *
 * Costs one short turn of the client's own model. Results are appended to
 * config/clients-tested.json (version, surface, date, checks).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Client = "antigravity" | "zcode";
// biome-ignore lint/suspicious/noExplicitAny: records are parsed JSONL of two clients
type Rec = Record<string, any>;

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PROBE = join(ROOT, "scripts", "probe");
const NODE = process.execPath;
const NAME = "pi-hub-probe";
const MARKET = "pi-hub-probe-local";

const args = process.argv.slice(2);
const client = args[0] as Client;
if (client !== "antigravity" && client !== "zcode") {
  console.error("usage: probe-client.ts <antigravity|zcode> [--app] [--keep] [--sleep <s>]");
  process.exit(2);
}
const flag = (f: string) => args.includes(f);
const sleepIdx = args.indexOf("--sleep");
const SLEEP = sleepIdx > 0 ? Number(args[sleepIdx + 1]) : 200;
const surface = flag("--app") ? "app" : "cli";

const home = join(homedir(), ".pi-hub", "probe", client);
const LOG = join(home, `log-${surface}.jsonl`);
const market = join(home, "market");
const pluginDir = join(market, NAME);

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function run(bin: string, argv: string[], opts: { cwd?: string; timeout?: number } = {}) {
  const r = spawnSync(bin, argv, {
    cwd: opts.cwd,
    encoding: "utf8",
    timeout: opts.timeout ?? 120_000,
  });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

function clientVersion(): string {
  const r = client === "antigravity" ? run("agy", ["--version"]) : run("zcode", ["version"]);
  return r.out.split("\n")[0] ?? "unknown";
}

// ---- plugin rendering -------------------------------------------------------------------

const AG_EVENTS = [
  "SessionStart",
  "PreToolUse",
  "PostToolUse",
  "PreInvocation",
  "PostInvocation",
  "Stop",
];
const ZC_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
];
const TOOL_EVENTS = new Set([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
]);

function renderPlugin(): void {
  rmSync(market, { recursive: true, force: true });
  mkdirSync(pluginDir, { recursive: true });
  const w = (rel: string, v: unknown) => {
    const p = join(pluginDir, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`);
  };
  const server = { command: NODE, args: [join(PROBE, "server.mjs"), LOG] };
  if (client === "antigravity") {
    w("plugin.json", { name: NAME, version: "0.0.1", description: "pi-hub client probe" });
    w("mcp_config.json", { mcpServers: { probe: { ...server, timeoutSeconds: 600 } } });
    const cmd = (ev: string) =>
      `${q(NODE)} ${q(join(PROBE, "hook.mjs"))} antigravity ${ev} ${q(LOG)}`;
    const spec: Rec = {};
    for (const ev of AG_EVENTS) {
      const h = { type: "command", command: cmd(ev), timeout: 5 };
      spec[ev] = TOOL_EVENTS.has(ev) ? [{ matcher: "*", hooks: [h] }] : [h];
    }
    w("hooks.json", { [NAME]: spec });
  } else {
    w(".zcode-plugin/plugin.json", {
      name: NAME,
      version: "0.0.1",
      description: "pi-hub client probe",
    });
    w(".mcp.json", { mcpServers: { probe: { type: "stdio", ...server, timeoutMs: 600_000 } } });
    const hooks: Rec = {};
    for (const ev of ZC_EVENTS) {
      hooks[ev] = [
        {
          hooks: [
            {
              type: "process",
              command: NODE,
              args: [join(PROBE, "hook.mjs"), "zcode", ev, LOG],
              timeoutMs: 5000,
            },
          ],
        },
      ];
    }
    w("hooks/hooks.json", { hooks });
    const mp = {
      name: MARKET,
      owner: { name: "pi-hub" },
      plugins: [{ name: NAME, source: `./${NAME}`, description: "pi-hub client probe" }],
    };
    writeFileSync(join(market, "marketplace.json"), `${JSON.stringify(mp, null, 2)}\n`);
    mkdirSync(join(market, ".claude-plugin"), { recursive: true });
    writeFileSync(
      join(market, ".claude-plugin", "marketplace.json"),
      `${JSON.stringify(mp, null, 2)}\n`,
    );
  }
}

function install(): void {
  const steps: [string, string[]][] =
    client === "antigravity"
      ? [
          ["agy", ["plugin", "validate", "--strict", pluginDir]],
          ["agy", ["plugin", "install", pluginDir]],
        ]
      : [
          ["zcode", ["plugins", "validate", "--source", market]],
          ["zcode", ["plugins", "marketplace", "add", market, "--yes"]],
          ["zcode", ["plugins", "install", `${NAME}@${MARKET}`, "--scope", "user", "--yes"]],
        ];
  for (const [bin, argv] of steps) {
    const r = run(bin, argv);
    console.log(`$ ${bin} ${argv.join(" ")}\n${r.out}\n`);
    if (r.code !== 0 && !/already/i.test(r.out))
      throw new Error(`${bin} ${argv[0]} ${argv[1]} failed`);
  }
}

function uninstall(): void {
  const steps: [string, string[]][] =
    client === "antigravity"
      ? [["agy", ["plugin", "uninstall", NAME]]]
      : [
          ["zcode", ["plugins", "uninstall", `${NAME}@${MARKET}`, "--force"]],
          ["zcode", ["plugins", "marketplace", "remove", MARKET, "--yes"]],
        ];
  for (const [bin, argv] of steps) console.log(`$ ${bin} ${argv.join(" ")}\n${run(bin, argv).out}`);
}

// ---- the turn ---------------------------------------------------------------------------

const PROMPT = [
  "This is an automated integration probe. Do exactly these steps, nothing else:",
  "1. Call the MCP tool probe_env.",
  "2. Call the MCP tool probe_unlock.",
  "3. If a tool named probe_secret is now available, call it; otherwise say NO_SECRET.",
  `4. Call the MCP tool probe_sleep with seconds = ${SLEEP}.`,
  "5. Reply DONE.",
].join("\n");

function makeRepo(): string {
  const dir = join(tmpdir(), `pi-hub-probe-${client}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "probe\n");
  return dir;
}

function runTurn(repo: string): string {
  const [bin, argv] =
    client === "antigravity"
      ? [
          "agy",
          [
            "-p",
            PROMPT,
            "--output-format",
            "text",
            ...(process.env.PROBE_AGY_SETTINGS
              ? ["--settings", process.env.PROBE_AGY_SETTINGS]
              : []),
          ],
        ]
      : ["zcode", ["-p", PROMPT, "--cwd", repo]];
  console.log(`$ (cd ${repo}) ${bin} -p <probe prompt>  … up to ${SLEEP + 300} s`);
  const r = run(bin, argv, { cwd: repo, timeout: (SLEEP + 300) * 1000 });
  console.log(r.out.slice(-3000));
  return r.out;
}

async function waitForApp(repo: string): Promise<void> {
  console.log(
    `\nOpen the desktop app FROM THE DOCK (not a terminal), open folder:\n  ${repo}\n` +
      "and in a NEW conversation paste:\n\n" +
      `${PROMPT}\n\nWaiting up to 60 min for the turn to finish (Ctrl-C to stop)…`,
  );
  const deadline = Date.now() + 60 * 60_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5000));
    const recs = readLog();
    const stops = recs.filter((r) => r.source === "hook" && r.event === "Stop");
    if (stops.length >= 2) return;
  }
}

// ---- analysis ---------------------------------------------------------------------------

function readLog(): Rec[] {
  if (!existsSync(LOG)) return [];
  return readFileSync(LOG, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Rec);
}

/** Process names from the agent up to the app, launchd side cut at the first `.app`. */
function chainNames(chain: Rec[]): string {
  const names: string[] = [];
  for (const c of chain.slice(1)) {
    const exe = String(c.command).split(" ")[0] ?? "";
    const app = exe.match(/([^/]+)\.app\//);
    names.push(app ? `${app[1]}.app:${exe.split("/").pop()}` : (exe.split("/").pop() ?? exe));
    if (app || names.length === 3) break; // the CLI's own parents are the terminal's
  }
  return names.join(" < ");
}

function cwdKind(cwd: string, servers: Rec[]): string {
  const project = servers.some((s) => s.env?.ZCODE_PROJECT_DIR === cwd || s.env?.PWD === cwd);
  if (cwd.includes(`${NAME}-`) || project) return "project";
  if (cwd.includes(`/plugins/${NAME}`) || cwd.includes(`/${NAME}/`)) return "plugin dir";
  return "other";
}

function analyze(recs: Rec[], output: string): Rec {
  const servers = recs.filter((r) => r.source === "server" && r.kind === "start");
  const calls = recs.filter((r) => r.source === "server" && r.kind === "call").map((r) => r.tool);
  const hooks = recs.filter((r) => r.source === "hook");
  const events = [...new Set(hooks.map((h) => h.event))];
  const stops = hooks.filter((h) => h.event === "Stop");
  const firstStopContinued = stops[0] ? stops[0].output !== "" && stops[0].output !== "{}" : false;
  const continuation = firstStopContinued && (stops.length >= 2 || /PINEAPPLE/.test(output));
  const server = servers[0];
  const stop = stops[0];
  // ADR-0007: the shim's socket is named after its parent pid; the hook finds it by walking
  // its own ancestors. Does the hook's chain contain the server's parent?
  const serverParent = server?.chain?.[0]?.ppid;
  const hookChain: number[] = (stop?.chain ?? []).map((c: Rec) => c.pid);
  const toolNames = [
    ...new Set(
      hooks
        .filter((h) => h.event === "PreToolUse")
        .map((h) => h.input?.toolCall?.name ?? h.input?.tool_name)
        .filter(Boolean),
    ),
  ];
  return {
    "1 hook fires": events.join(", ") || "no hook ran",
    "1 stop input keys": stop ? Object.keys(stop.input ?? {}).join(", ") : "—",
    "1 stop continues turn": continuation ? "yes" : stops.length ? "no" : "no Stop event",
    "1 hook ms (max)": hooks.length ? Math.max(...hooks.map((h) => h.ms)) : "—",
    // The committed record keeps process names only, no pids or home paths.
    "2 server chain": server ? chainNames(server.chain) : "—",
    "2 hook chain": stop ? chainNames(stop.chain) : "—",
    "2 hook reaches shim parent": serverParent
      ? hookChain.includes(serverParent)
        ? "yes"
        : "no"
      : "—",
    "3 server cwd": server ? cwdKind(server.cwd, servers) : "—",
    // keys only: values (home paths) stay in the local log, not in the committed record
    "3 server env keys": server
      ? Object.keys(server.env)
          .filter((k) => !/^CLAUDE_(CODE_|AGENT_|EFFORT|PID|PREVIEW)/.test(k)) // our own host
          .sort()
          .join(", ")
      : "—",
    "3 node on PATH": server
      ? String(
          (server.env.PATH ?? "").split(":").some((d: string) => d && existsSync(join(d, "node"))),
        )
      : "—",
    "3 server processes": servers.length,
    "4 list_changed honoured": calls.includes("probe_secret") ? "yes" : "no",
    "5 sleep survived":
      recs.some((r) => r.kind === "sleep_end") && /DONE|PINEAPPLE/.test(output)
        ? `yes (${SLEEP} s)`
        : "no / unknown",
    "6 tools called": calls.join(", ") || "none (blocked by approval?)",
    "6 PreToolUse tool names": toolNames.join(", ") || "—",
  };
}

// ---- main -------------------------------------------------------------------------------

async function main() {
  if (flag("--uninstall")) return uninstall();
  mkdirSync(home, { recursive: true });
  rmSync(LOG, { force: true });
  for (const f of execFileSync("ls", [tmpdir()], { encoding: "utf8" }).split("\n")) {
    if (f.startsWith("pi-hub-probe-stop-")) rmSync(join(tmpdir(), f), { force: true });
  }
  const version = clientVersion();
  renderPlugin();
  install();
  const repo = makeRepo();
  let output = "";
  try {
    if (surface === "app") await waitForApp(repo);
    else output = runTurn(repo);
  } finally {
    if (!flag("--keep")) uninstall();
  }
  const checks = analyze(readLog(), output);
  console.log(`\n== ${client} ${surface} ${version}`);
  for (const [k, v] of Object.entries(checks)) console.log(`${k.padEnd(30)} ${v}`);
  const file = join(ROOT, "config", "clients-tested.json");
  const all = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Rec[]) : [];
  const date = new Date().toISOString().slice(0, 10);
  const rest = all.filter((r) => !(r.client === client && r.surface === surface));
  rest.push({ client, surface, version, date, checks });
  writeFileSync(file, `${JSON.stringify(rest, null, 2)}\n`);
  console.log(`\nlog: ${LOG}\nrecorded: ${file}`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
