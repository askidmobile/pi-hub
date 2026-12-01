import { spawn } from "node:child_process";
import { hostname } from "node:os";
import { PROTOCOL_VERSION } from "@pi-hub/protocol";
import { connectWithAutostart, hubCommand, hubEnv } from "./hub-socket.js";
import { socketPath } from "./paths.js";

/**
 * The build-box end of a remote session (stage 4 FR-308): `ssh host pi-hub-shim --relay`.
 * Connects to the hub on this machine (starting it if needed) and copies bytes both ways; the
 * laptop's shim sends the `hello` itself. No logic of its own.
 */
export async function runRelay(): Promise<void> {
  process.stdin.pause();
  const socket = await connectWithAutostart(socketPath());
  if (!socket) {
    process.stdout.write(
      `${JSON.stringify({
        type: "hello_reject",
        reason: "unavailable",
        message: `хаб на ${hostname()} не запустился за 3 с: запустите там pi-hub doctor`,
      })}\n`,
    );
    process.exit(1);
  }
  socket.on("error", () => undefined);
  socket.on("close", () => process.exit(0));
  process.stdin.on("end", () => socket.end());
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
}

/** `pi-hub-shim --version`: what `pi-hub init --remote` checks on the build-box (FR-323). */
export function printVersion(): void {
  process.stdout.write(`${JSON.stringify({ shim: "pi-hub-shim", protocol: PROTOCOL_VERSION })}\n`);
}

/**
 * `pi-hub-shim doctor|status …` on the build-box: the hub CLI in the environment the daemon
 * gets from the shim, so `doctor` sees what the workers will see (FR-323, FR-324).
 */
export function runHubCli(args: string[]): void {
  const [cmd, ...pre] = hubCommand();
  const child = spawn(cmd as string, [...pre, ...args], { stdio: "inherit", env: hubEnv() });
  child.on("error", (e) => {
    process.stderr.write(`pi-hub не найден рядом с pi-hub-shim: ${e.message}\n`);
    process.exit(127);
  });
  child.on("exit", (code) => process.exit(code ?? 1));
}
