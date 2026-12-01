import { basename } from "node:path";

/**
 * File overlap between tasks of one project (stage 4 FR-320, D-316): a task that changes a
 * file another active or unmerged task also changes gets a warning, so the senior can
 * coordinate before merging. Lock files always overlap and say nothing — they are left out,
 * as are the project's `overlap_ignore` globs.
 */
export const LOCK_FILES: ReadonlySet<string> = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "Cargo.lock",
  "poetry.lock",
  "Pipfile.lock",
  "uv.lock",
  "go.sum",
  "Gemfile.lock",
  "composer.lock",
  "mix.lock",
  "pubspec.lock",
  "Podfile.lock",
  "flake.lock",
]);

const MAX_PATHS = 5;
const MAX_TASKS = 5;

/** `*` = any characters but `/`, `**` = anything, `?` = one character. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export function ignored(path: string, globs: readonly RegExp[]): boolean {
  return LOCK_FILES.has(basename(path)) || globs.some((g) => g.test(path));
}

/** «пересечение с t_0101: src/api.ts, src/db.ts» per overlapping task, at most 5 tasks. */
export function overlapWarnings(
  mine: readonly string[],
  others: readonly { id: string; files: readonly string[] }[],
  ignoreGlobs: readonly string[] = [],
): string[] {
  const globs = ignoreGlobs.map(globToRegExp);
  const own = new Set(mine.filter((f) => !ignored(f, globs)));
  if (!own.size) return [];
  const out: string[] = [];
  for (const o of others) {
    const common = o.files.filter((f) => own.has(f));
    if (!common.length) continue;
    const shown = common.slice(0, MAX_PATHS).join(", ");
    const more = common.length > MAX_PATHS ? ` и ещё ${common.length - MAX_PATHS}` : "";
    out.push(`пересечение с ${o.id}: ${shown}${more}`);
    if (out.length >= MAX_TASKS) break;
  }
  return out;
}
