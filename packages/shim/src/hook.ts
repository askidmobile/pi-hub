/**
 * `pi-hub-shim hook stop --client <kind>` (stage 2 spec FR-109, FR-110; plan PD-102, PD-111;
 * stage 4 FR-309; spec 2026-12-02 FR-C05).
 * Reads the hook JSON from stdin and asks the MCP shim of its own session: the nearest ancestor
 * with `<hub home>/run/<pid>-<project key>.sock` or `<pid>.sock` (plan PD-401, PD-409, PD-C09).
 * Without one (an old shim, a socket two sessions share, a socket that could not be opened) it
 * asks the hub one `hook_query` over the hub socket, as in stage 2. When told to block it prints
 * the client's own reply (`formatHookReply`). Any failure (no hub, timeout, bad input, unknown
 * client) prints nothing and exits 0: the senior is never blocked by a broken hook.
 * The whole run stays within ~80 ms; failures go to `<hub home>/logs/hooks.log`.
 */
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { type ClientKind, isClientKind } from "@pi-hub/protocol/status";
import { PROTOCOL_VERSION } from "@pi-hub/protocol/version";
import { hookSocketPath, hubHome, projectKey, socketPath } from "./paths.js";

const BUDGET_MS = 80;
const STDIN_MS = 30;

/** What the hook needs from the client's JSON: snake_case (Claude Code, Codex, ZCode) or camelCase (Antigravity). */
export interface HookInput {
  cwd?: string;
  stopHookActive?: boolean;
}

export function parseHookInput(raw: string): HookInput {
  let v: Record<string, unknown> = {};
  try {
    const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object") v = parsed as Record<string, unknown>;
  } catch {
    // keep defaults: the hub still finds the session by PID
  }
  const active = v.stop_hook_active ?? v.stopHookActive;
  return {
    ...(typeof v.cwd === "string" ? { cwd: v.cwd } : {}),
    ...(typeof active === "boolean" ? { stopHookActive: active } : {}),
  };
}

/**
 * The reply that makes the client continue its turn with `reason` (ADR-0015 decision 2):
 * Antigravity continues on `continue`, the others on `block`.
 */
export function formatHookReply(client: ClientKind, reason: string): string {
  return JSON.stringify({ decision: client === "antigravity" ? "continue" : "block", reason });
}

interface HookReply {
  type?: string;
  block?: boolean;
  reason?: string;
  /** The shim shares its socket with another session: only the hub can tell whose Stop this is. */
  ask_hub?: boolean;
}

function readStdin(ms: number): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    let data = "";
    const done = () => {
      clearTimeout(timer);
      process.stdin.pause();
      resolve(data);
    };
    const timer = setTimeout(done, ms);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c: string) => {
      data += c;
    });
    process.stdin.once("end", done);
    process.stdin.once("error", done);
  });
}

function ask(query: Record<string, unknown>, ms: number, path = socketPath()): Promise<HookReply> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(path);
    let buf = "";
    const timer = setTimeout(
      () => {
        socket.destroy();
        reject(new Error(`хаб не ответил за ${ms} мс`));
      },
      Math.max(1, ms),
    );
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${JSON.stringify(query)}\n`));
    socket.on("data", (c: string) => {
      buf += c;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      clearTimeout(timer);
      socket.destroy();
      try {
        resolve(JSON.parse(buf.slice(0, nl)) as HookReply);
      } catch {
        reject(new Error("хаб прислал неверный ответ"));
      }
    });
    socket.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

const MAX_ANCESTORS = 6;

function parentOf(pid: number): Promise<number | null> {
  return new Promise((resolve) => {
    execFile("ps", ["-o", "ppid=", "-p", String(pid)], { timeout: 30 }, (err, out) => {
      const n = Number.parseInt(String(out).trim(), 10);
      resolve(err || !Number.isFinite(n) ? null : n);
    });
  });
}

/**
 * The socket of this session's MCP shim: the shim names it by the agent's PID (plus the project
 * key when it knows its project), and the agent is our parent or a few steps up
 * (`claude → sh → hook`). Socket files are checked before each `ps`, so the usual case costs no
 * process at all (PD-409).
 */
/** `<pid>-<key>.sock`, then `<pid>.sock`, then the only `<pid>-*.sock` (the hook ran outside the project). */
function socketOf(dir: string, pid: number, key: string | null): string | null {
  const named = key
    ? [hookSocketPath(pid, key), hookSocketPath(pid, null)]
    : [hookSocketPath(pid, null)];
  for (const path of named) if (existsSync(path)) return path;
  const keyed = readdirSync(dir).filter((f) => f.startsWith(`${pid}-`) && f.endsWith(".sock"));
  return keyed.length === 1 && keyed[0] ? join(dir, keyed[0]) : null;
}

export async function findShimSocket(cwd: string, startPid = process.ppid): Promise<string | null> {
  const dir = join(hubHome(), "run");
  if (!existsSync(dir)) return null;
  const key = projectKey(cwd);
  let pid: number | null = startPid;
  for (let i = 0; i < MAX_ANCESTORS && pid && pid > 1; i++) {
    const found = socketOf(dir, pid, key);
    if (found) return found;
    pid = await parentOf(pid);
  }
  return null;
}

function logFailure(error: string): void {
  try {
    const dir = join(hubHome(), "logs");
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, "hooks.log"),
      `${JSON.stringify({ time: new Date().toISOString(), source: "shim", pid: process.pid, decision: "pass", why: error })}\n`,
    );
  } catch {
    // nothing else to do
  }
}

function finish(output: string): void {
  if (output) process.stdout.write(output, () => process.exit(0));
  else process.exit(0);
}

export async function runHook(event: string | undefined): Promise<void> {
  const deadline = Date.now() + BUDGET_MS;
  try {
    if (event !== "stop") throw new Error(`неизвестное событие хука: ${event ?? "—"}`);
    const i = process.argv.indexOf("--client");
    const client = (i >= 0 ? process.argv[i + 1] : undefined) ?? "claude-code";
    if (!isClientKind(client)) throw new Error(`неизвестный клиент хука: ${client}`);
    const input = parseHookInput(await readStdin(STDIN_MS));
    const cwd = input.cwd ?? process.cwd();
    const local = await findShimSocket(cwd);
    if (local) {
      try {
        const r = await ask(
          { type: "hook_query", stop_hook_active: input.stopHookActive === true },
          deadline - Date.now(),
          local,
        );
        if (r.type === "hook_reply" && r.block && r.reason) {
          return finish(formatHookReply(client, r.reason));
        }
        if (!r.ask_hub) return finish("");
      } catch {
        // a stale socket of a dead shim: ask the hub instead
      }
    }
    const reply = await ask(
      {
        type: "hook_query",
        protocol_version: PROTOCOL_VERSION,
        event: "stop",
        client,
        pid: process.pid,
        cwd,
        ...(input.stopHookActive !== undefined ? { stop_hook_active: input.stopHookActive } : {}),
      },
      deadline - Date.now(),
    );
    if (reply.type === "hook_reply" && reply.block && reply.reason) {
      return finish(formatHookReply(client, reply.reason));
    }
  } catch (e) {
    logFailure((e as Error).message);
  }
  finish("");
}
