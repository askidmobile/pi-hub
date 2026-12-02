import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isCompatible, PROTOCOL_VERSION } from "@pi-hub/protocol";
import { parseDocument } from "yaml";
import type { HubPaths } from "../config/paths.js";
import type { Check } from "./doctor.js";

/**
 * The CLI side of a remote hub (stage 4 FR-323, FR-324): the laptop reaches the build-box
 * with exactly the command the shim uses — `ssh -o BatchMode=yes … host remote_command …` —
 * so `init --remote` and `doctor` see what the session will see.
 */
export interface RemoteTarget {
  /** `ssh://[user@]host[:port]` */
  remote: string;
  remote_command?: string | undefined;
}

export interface RemoteRun {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

const SHIM = "pi-hub-shim";

/** `build-box`, `user@build-box:2222` or `ssh://…` → `ssh://…`. */
export function toRemoteUrl(host: string): string {
  return host.startsWith("ssh://") ? host : `ssh://${host}`;
}

export function sshTarget(remote: string): { host: string; port?: string } {
  const m = /^ssh:\/\/([^/:]+)(?::(\d+))?\/?$/.exec(remote);
  if (!m) return { host: remote.replace(/^ssh:\/\//, "") };
  return m[2] ? { host: m[1] as string, port: m[2] } : { host: m[1] as string };
}

/** The same argv as the shim's `remote.ts` (the shim has no access to hub code). */
export function sshArgv(t: RemoteTarget, args: string[], env = process.env): string[] {
  const ssh = env.PI_HUB_SSH ? (JSON.parse(env.PI_HUB_SSH) as string[]) : ["ssh"];
  const { host, port } = sshTarget(t.remote);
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
    t.remote_command || SHIM,
    ...args,
  ];
}

export function runRemote(
  t: RemoteTarget,
  args: string[],
  timeoutMs = 15_000,
  env = process.env,
): Promise<RemoteRun> {
  const started = Date.now();
  const [cmd, ...rest] = sshArgv(t, args, env);
  return new Promise((resolve) => {
    const child = spawn(cmd as string, rest, { stdio: ["ignore", "pipe", "pipe"], env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b: Buffer) => {
      stdout += b.toString("utf8");
    });
    child.stderr.on("data", (b: Buffer) => {
      stderr = (stderr + b.toString("utf8")).slice(-4000);
    });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (e) => {
      stderr += e.message;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr: stderr.trim(), ms: Date.now() - started });
    });
  });
}

/** What went wrong with ssh, in words the user can act on. */
export function explainSsh(t: RemoteTarget, r: RemoteRun): string {
  const { host } = sshTarget(t.remote);
  const said = r.stderr.split("\n").filter(Boolean).slice(-2).join(" | ");
  if (/\bnode: (?:command )?not found|env: ['‘]?node['’]?: No such file/.test(r.stderr)) {
    return `${t.remote_command || SHIM} на ${host} не нашёл node: неинтерактивный ssh не загружает nvm и профиль оболочки. Укажите в remote_command полный путь к node и к shim: pi-hub init --remote ${host} --remote-command "/путь/к/node /путь/к/pi-hub/packages/shim/dist/index.js"`;
  }
  if (r.code === 127 || /command not found|No such file or directory/i.test(r.stderr)) {
    return `${t.remote_command || SHIM} не найден на ${host}: укажите remote_command с полным путём (pi-hub init --remote ${host} --remote-command /путь/к/pi-hub-shim)`;
  }
  if (/Permission denied|Host key verification failed|password/i.test(r.stderr)) {
    return `ssh ${host} требует пароль или подтверждение ключа хоста (${said}): настройте вход по ключу и один раз выполните ssh ${host} вручную`;
  }
  return `ssh ${host} не удался (код ${r.code ?? "таймаут"}): ${said || "нет ответа"}`;
}

/**
 * ssh, protocol version and response time of the remote hub, then the build-box's own
 * `doctor` run through its shim, in the environment its daemon gets (FR-323, FR-324).
 */
export async function remoteChecks(t: RemoteTarget, env = process.env): Promise<Check[]> {
  const { host } = sshTarget(t.remote);
  const version = await runRemote(t, ["--version"], 15_000, env);
  if (version.code !== 0)
    return [{ name: "удалённый хаб", level: "fail", detail: explainSsh(t, version) }];
  let protocol = "";
  try {
    protocol =
      (JSON.parse(version.stdout.trim().split("\n").pop() ?? "") as { protocol?: string })
        .protocol ?? "";
  } catch {
    // an old shim without --version JSON
  }
  if (!protocol || !isCompatible(protocol, PROTOCOL_VERSION)) {
    return [
      {
        name: "удалённый хаб",
        level: "fail",
        detail: `${host}: протокол ${protocol || "неизвестен"}, здесь ${PROTOCOL_VERSION} — обновите pi-hub на обеих машинах до одной версии`,
      },
    ];
  }
  const checks: Check[] = [
    {
      name: "удалённый хаб",
      level: version.ms > 5_000 ? "warn" : "ok",
      detail: `${host}: ssh по ключу, протокол ${protocol}, ответ ${version.ms} мс`,
    },
  ];
  const doctor = await runRemote(t, ["doctor", "--json"], 60_000, env);
  try {
    const remote = JSON.parse(doctor.stdout) as Check[];
    for (const c of remote) checks.push({ ...c, name: `${host}: ${c.name}` });
  } catch {
    checks.push({
      name: `${host}: doctor`,
      level: "fail",
      detail: `pi-hub doctor на ${host} не ответил: ${doctor.stderr.split("\n").slice(-2).join(" | ") || `код ${doctor.code}`}`,
    });
  }
  return checks;
}

/**
 * `init --remote`: `transport.remote` (and `remote_command`) in config.yaml for the CLI, and
 * `shim.json` for the shim, which reads no YAML (plan PD-406).
 */
export function writeRemoteConfig(paths: HubPaths, t: RemoteTarget): string[] {
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  const before = existsSync(paths.config) ? readFileSync(paths.config, "utf8") : "";
  const doc = parseDocument(before);
  doc.setIn(["transport", "remote"], t.remote);
  if (t.remote_command) doc.setIn(["transport", "remote_command"], t.remote_command);
  else doc.deleteIn(["transport", "remote_command"]);
  writeFileSync(paths.config, doc.toString(), { mode: 0o600 });
  const shim = join(paths.home, "shim.json");
  writeFileSync(
    shim,
    `${JSON.stringify({ remote: t.remote, ...(t.remote_command ? { remote_command: t.remote_command } : {}) }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return [paths.config, shim];
}
