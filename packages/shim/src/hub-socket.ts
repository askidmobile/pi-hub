import { spawn } from "node:child_process";
import net from "node:net";
import { homedir } from "node:os";
import { delimiter, dirname } from "node:path";

/**
 * Reaching the hub daemon on this machine: connect to its socket, start `pi-hub serve` when
 * it is not running. Shared by the MCP pipe and the `--relay` end of a remote session.
 */
const CONNECT_BUDGET_MS = 3_000;
const RETRY_MS = 100;

function jsonCommand(raw: string | undefined): string[] | null {
  if (!raw) return null;
  const parsed = JSON.parse(raw) as unknown;
  return Array.isArray(parsed) && parsed.length && parsed.every((x) => typeof x === "string")
    ? parsed
    : null;
}

/** `pi-hub serve`; tests and wrappers override it with `PI_HUB_SERVE_COMMAND` (JSON array). */
export function serveCommand(): string[] {
  return jsonCommand(process.env.PI_HUB_SERVE_COMMAND) ?? ["pi-hub", "serve"];
}

/** The `pi-hub` CLI: `PI_HUB_COMMAND` (JSON array) or `pi-hub`. */
export function hubCommand(): string[] {
  return jsonCommand(process.env.PI_HUB_COMMAND) ?? ["pi-hub"];
}

/**
 * The environment for `pi-hub` started by the shim. A non-interactive ssh does not load nvm,
 * so `pi-hub` may be missing from PATH; it is installed next to the node running us.
 */
export function hubEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
  };
}

export function tryConnect(path: string): Promise<net.Socket | null> {
  return new Promise((resolve) => {
    const s = net.connect(path);
    s.once("connect", () => resolve(s));
    s.once("error", () => resolve(null));
  });
}

function startDaemon(): void {
  const [cmd, ...args] = serveCommand();
  try {
    const child = spawn(cmd as string, args, {
      detached: true,
      stdio: "ignore",
      cwd: homedir(),
      env: hubEnv(),
    });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    /* reported by the caller */
  }
}

export async function connectWithAutostart(path: string): Promise<net.Socket | null> {
  const deadline = Date.now() + CONNECT_BUDGET_MS;
  let started = false;
  for (;;) {
    const s = await tryConnect(path);
    if (s) return s;
    if (!started) {
      startDaemon();
      started = true;
    }
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, RETRY_MS));
  }
}
