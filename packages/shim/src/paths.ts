import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** `~/.pi-hub` or `PI_HUB_HOME` (same rules as the hub's config/paths.ts). */
export function hubHome(): string {
  return process.env.PI_HUB_HOME?.replace(/^~(?=\/|$)/, homedir()) ?? join(homedir(), ".pi-hub");
}

export function socketPath(): string {
  return process.env.PI_HUB_SOCKET || join(hubHome(), "hub.sock");
}

/** True if `dir` or one of its parents has `.git` (a directory, or a file in a worktree). */
function insideGit(dir: string): boolean {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return true;
    if (dirname(d) === d) return false;
  }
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
