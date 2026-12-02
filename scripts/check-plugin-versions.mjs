#!/usr/bin/env node
// A plugin whose files changed must raise `version` in its manifest (spec 2026-12-02 FR-C16):
// installed plugins are compared with the repository by version, so an unchanged version hides
// new texts from `doctor` and from the client's own update.
//   node scripts/check-plugin-versions.mjs [base]   base: env BASE, else HEAD~1
// Compares `base` with the working tree. Plugins without a manifest (Codex) are skipped.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const targets = JSON.parse(readFileSync(join(root, "plugins", "_shared", "targets.json"), "utf8"));
const base = process.argv[2] ?? process.env.BASE ?? "HEAD~1";
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const changed = git("diff", "--name-only", base, "--", "plugins").split("\n").filter(Boolean);
const untracked = git("ls-files", "--others", "--exclude-standard", "--", "plugins")
  .split("\n")
  .filter(Boolean);
const files = [...changed, ...untracked];

function versionAt(ref, path) {
  try {
    return JSON.parse(git("show", `${ref}:${path}`)).version ?? null;
  } catch {
    return null; // the manifest is new
  }
}

const errors = [];
for (const [client, t] of Object.entries(targets)) {
  if (!t.manifest) continue;
  const prefix = `plugins/${t.dir}/`;
  const touched = files.filter((f) => f.startsWith(prefix));
  if (!touched.length) continue;
  const manifest = prefix + t.manifest;
  if (!existsSync(join(root, manifest))) {
    errors.push(`${client}: ${manifest} is missing`);
    continue;
  }
  const before = versionAt(base, manifest);
  const now = JSON.parse(readFileSync(join(root, manifest), "utf8")).version;
  if (before !== null && before === now) {
    errors.push(
      `${client}: ${touched.length} file(s) changed, ${manifest} still has version ${now}`,
    );
  }
}
if (errors.length) {
  console.error(`raise the plugin version:\n  ${errors.join("\n  ")}`);
  process.exit(1);
}
console.log(`plugin versions ok (base ${base})`);
