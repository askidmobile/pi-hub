import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** `~/.pi-hub` or `PI_HUB_HOME` (same rules as the hub's config/paths.ts). */
export function hubHome(): string {
  return process.env.PI_HUB_HOME?.replace(/^~(?=\/|$)/, homedir()) ?? join(homedir(), ".pi-hub");
}

export function socketPath(): string {
  return process.env.PI_HUB_SOCKET || join(hubHome(), "hub.sock");
}

/** The nearest folder with `.git` (a directory, or a file in a worktree) at or above `dir`. */
function gitRoot(dir: string): string | null {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return null;
  }
}

function insideGit(dir: string): boolean {
  return gitRoot(dir) !== null;
}

/** Short key of the project that holds `dir`, or null outside git (ADR-0015 decision 5). */
export function projectKey(dir: string): string | null {
  let real: string;
  try {
    real = realpathSync(dir); // the hook's cwd and the shim's may differ by a symlink (/var, /private/var)
  } catch {
    return null;
  }
  const root = gitRoot(real);
  return root ? createHash("sha256").update(root).digest("hex").slice(0, 8) : null;
}

/**
 * The shim's hook socket: `run/<agent pid>-<project key>.sock`, or `run/<agent pid>.sock` when
 * the project is unknown. Apps run several shims under one agent process; the key keeps
 * sessions of different projects apart (ADR-0015 decision 5).
 */
export function hookSocketPath(agentPid: number, key: string | null): string {
  return join(hubHome(), "run", key ? `${agentPid}-${key}.sock` : `${agentPid}.sock`);
}

/**
 * The senior's project folder for `hello`: `PI_HUB_PROJECT_DIR`, unless it is not inside a git
 * repository while `cwd` is. The Claude desktop app starts sessions from pre-spawned processes
 * whose `CLAUDE_PROJECT_DIR` still points at `~/.claude/spares/…` after they move to the project.
 */
export function projectDir(envDir: string | undefined, cwd: string): string {
  if (!envDir) return cwd;
  return insideGit(envDir) || !insideGit(cwd) ? envDir : cwd;
}
