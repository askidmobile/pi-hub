import { isAbsolute } from "node:path";
import { remoteUrl } from "../workspaces/repo.js";

/**
 * Remote git addresses (stage 4 FR-308, plan PD-410). A senior on a laptop and a hub on a
 * build-box name the same repository by its `origin`, written differently on each machine:
 * the key is `host/path` — host lower-cased, no scheme, user, password, port, `.git` or
 * trailing `/`. Path case is kept (GitLab and self-hosted servers tell it apart). Local paths
 * and `file://` become an absolute path without `.git`. ssh host aliases are not expanded.
 */
export function normalizeRemote(url: string): string | null {
  let u = url.trim();
  if (!u) return null;
  if (u.startsWith("file://")) u = u.slice("file://".length);
  if (isAbsolute(u)) return stripGit(u);
  // scp-like: [user@]host:path (no scheme, no slash before the colon)
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(u);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    return join(scp[1] as string, scp[2] as string);
  }
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    return null;
  }
  if (!parsed.hostname) return null;
  return join(parsed.hostname, decodeURIComponent(parsed.pathname));
}

function join(host: string, path: string): string | null {
  const p = stripGit(path.replace(/^\/+/, ""));
  return p ? `${host.toLowerCase()}/${p}` : null;
}

function stripGit(path: string): string {
  return path.replace(/\/+$/, "").replace(/\.git$/, "");
}

/** The address with any password removed, for the database and logs (PD-410). */
export function redactRemote(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password) {
      parsed.password = "";
      return parsed.toString();
    }
  } catch {
    // scp-like or a path: no password to remove
  }
  return url;
}

export type OriginMatch =
  | { ok: true; repoRoot: string }
  | { ok: false; reason: "no_project_for_origin" | "ambiguous_origin"; message: string };

/**
 * The allowed repository whose `origin` is the same repository as `origin` (FR-308).
 * None or several — a refusal the senior can act on.
 */
export async function matchProjectByOrigin(
  origin: string,
  allowedRepos: readonly string[],
  readRemote: (repo: string) => Promise<string | null> = remoteUrl,
): Promise<OriginMatch> {
  const key = normalizeRemote(origin);
  const shown = redactRemote(origin);
  if (!key) {
    return {
      ok: false,
      reason: "no_project_for_origin",
      message: `не удалось разобрать remote ${shown}`,
    };
  }
  const found: string[] = [];
  for (const repo of allowedRepos) {
    const remote = await readRemote(repo);
    if (remote && normalizeRemote(remote) === key) found.push(repo);
  }
  if (found.length === 1) return { ok: true, repoRoot: found[0] as string };
  if (found.length === 0) {
    return {
      ok: false,
      reason: "no_project_for_origin",
      message: `на хабе нет разрешённого репозитория с remote ${shown}: склонируйте его и добавьте в allowed_repos`,
    };
  }
  return {
    ok: false,
    reason: "ambiguous_origin",
    message: `remote ${shown} есть у нескольких разрешённых репозиториев: ${found.join(", ")}; оставьте в allowed_repos один`,
  };
}
