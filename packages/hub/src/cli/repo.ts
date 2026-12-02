import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isSeq, parseDocument } from "yaml";
import { expandHome } from "../config/paths.js";
import { gitTopLevel } from "../workspaces/repo.js";

/**
 * `pi-hub repo add [path]`: connect a project to the hub by adding its git root to
 * `allowed_repos`. A CLI command and not an MCP tool on purpose: `allowed_repos` is the hub's
 * boundary, so the senior reaches it only through the shell, where the client asks the user.
 * The running daemon picks the change up by itself (`watchAllowedRepos`).
 */
export type RepoAddResult =
  | { ok: true; repoRoot: string; added: boolean }
  | { ok: false; message: string };

export async function addRepo(configFile: string, path: string): Promise<RepoAddResult> {
  const repoRoot = await gitTopLevel(resolve(expandHome(path)));
  if (!repoRoot) return { ok: false, message: `${path} не git-репозиторий` };
  const before = existsSync(configFile) ? readFileSync(configFile, "utf8") : "";
  const doc = parseDocument(before);
  const node = doc.get("allowed_repos");
  const current = isSeq(node)
    ? node.items.map((i) => String((i as { value?: unknown }).value ?? i))
    : [];
  if (current.some((r) => resolve(expandHome(r)) === repoRoot))
    return { ok: true, repoRoot, added: false };
  if (isSeq(node)) node.add(doc.createNode(repoRoot));
  else doc.set("allowed_repos", doc.createNode([repoRoot]));
  writeFileSync(configFile, doc.toString(), { mode: 0o600 });
  return { ok: true, repoRoot, added: true };
}
