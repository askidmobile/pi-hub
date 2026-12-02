import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { hubHome } from "./paths.js";

/**
 * The laptop end of a remote hub (stage 4 FR-308, plan PD-406): `~/.pi-hub/shim.json`
 * `{remote, remote_command}` written by `pi-hub init --remote`. The shim runs
 * `ssh host remote_command --relay` and speaks the usual hub protocol over its stdio.
 * ssh never waits for a password or a host key (BatchMode, ConnectTimeout).
 */
export interface ShimRemote {
  remote: string;
  remote_command?: string;
}

export function readShimConfig(): ShimRemote | null {
  try {
    const raw = JSON.parse(readFileSync(join(hubHome(), "shim.json"), "utf8")) as ShimRemote;
    return typeof raw.remote === "string" && raw.remote ? raw : null;
  } catch {
    return null;
  }
}

/** `ssh://user@host:port` or a bare `host` / `user@host` (an ~/.ssh/config alias). */
export function sshTarget(remote: string): { host: string; port?: string } {
  const m = /^ssh:\/\/([^/:]+)(?::(\d+))?\/?$/.exec(remote);
  if (!m) return { host: remote };
  return m[2] ? { host: m[1] as string, port: m[2] } : { host: m[1] as string };
}

export function sshArgv(cfg: ShimRemote, args: string[]): string[] {
  const ssh = process.env.PI_HUB_SSH ? (JSON.parse(process.env.PI_HUB_SSH) as string[]) : ["ssh"];
  const { host, port } = sshTarget(cfg.remote);
  return [
    ...ssh,
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    ...(port ? ["-p", port] : []),
    host,
    cfg.remote_command || "pi-hub-shim",
    ...args,
  ];
}

/** `origin` and the current branch and commit of the senior's project (FR-308, FR-312). */
export function projectGit(cwd: string): {
  origin?: string;
  local_head?: { branch: string; commit: string };
} {
  const run = (args: string[]) => {
    try {
      return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return "";
    }
  };
  const origin = run(["remote", "get-url", "origin"]);
  const branch = run(["rev-parse", "--abbrev-ref", "HEAD"]);
  const commit = run(["rev-parse", "HEAD"]);
  return {
    ...(origin ? { origin } : {}),
    ...(branch && commit ? { local_head: { branch, commit } } : {}),
  };
}

/** A running `ssh … --relay` as one duplex stream, and what ssh said on stderr. */
export interface RemotePipe {
  stream: Duplex;
  /** Last stderr lines and the exit code once ssh is gone. */
  why(): { stderr: string; code: number | null };
}

export function spawnRelay(cfg: ShimRemote): RemotePipe {
  const [cmd, ...args] = sshArgv(cfg, ["--relay"]);
  const child = spawn(cmd as string, args, { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  let code: number | null = null;
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c: string) => {
    stderr = (stderr + c).slice(-2000);
  });
  child.stdin.on("error", () => undefined);
  const stream = new Duplex({
    read() {
      child.stdout.resume();
    },
    write(chunk, _enc, cb) {
      if (child.stdin.writable) child.stdin.write(chunk, () => cb());
      else cb();
    },
    final(cb) {
      child.stdin.end();
      cb();
    },
    destroy(err, cb) {
      if (code === null) child.kill();
      cb(err);
    },
  });
  child.stdout.on("data", (c: Buffer) => {
    if (!stream.push(c)) child.stdout.pause();
  });
  child.on("error", (e) => {
    stderr += e.message;
  });
  child.on("close", (c) => {
    code = c ?? 255;
    stream.destroy();
  });
  return { stream, why: () => ({ stderr: stderr.trim(), code }) };
}

/**
 * «хаб build-box недоступен: …» with what to do about it: key-based ssh, or the path of the
 * shim on the build-box (FR-308, FR-323 acceptance criteria).
 */
export function remoteError(
  cfg: ShimRemote,
  base: string,
  stderr: string,
  code: number | null,
): string {
  const { host } = sshTarget(cfg.remote);
  const said = stderr.split("\n").filter(Boolean).slice(-2).join(" | ");
  if (/\bnode: (?:command )?not found|env: ['‘]?node['’]?: No such file/.test(stderr)) {
    return `хаб ${host} недоступен: pi-hub-shim там не нашёл node (неинтерактивный ssh не загружает nvm); укажите remote_command с полными путями к node и shim (pi-hub init --remote ${host} --remote-command "/путь/к/node /путь/к/shim/dist/index.js")`;
  }
  if (code === 127 || /command not found|No such file or directory/i.test(stderr)) {
    return `pi-hub-shim не найден на ${host}: укажите remote_command с полным путём (pi-hub init --remote ${host} --remote-command /путь/к/pi-hub-shim)`;
  }
  if (/Permission denied|Host key verification failed|password/i.test(stderr)) {
    return `хаб ${host} недоступен: ssh требует пароль или подтверждение ключа хоста (${said}); настройте вход по ключу и один раз выполните ssh ${host} вручную`;
  }
  return `хаб ${host} недоступен: ${said || base}`;
}
