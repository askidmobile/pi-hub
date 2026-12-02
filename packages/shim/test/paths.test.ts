import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { projectDir } from "../src/paths.js";

describe("projectDir", () => {
  const root = mkdtempSync(join(tmpdir(), "shim-paths-"));
  const repo = join(root, "repo");
  const sub = join(repo, "src", "app");
  const worktree = join(root, "wt");
  const spare = join(root, "spares", "spare-1");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(sub, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, ".git"), "gitdir: /elsewhere\n");
  mkdirSync(spare, { recursive: true });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("no variable: cwd", () => {
    expect(projectDir(undefined, repo)).toBe(repo);
    expect(projectDir("", repo)).toBe(repo);
  });
  it("variable inside a repository wins over cwd", () => {
    expect(projectDir(sub, root)).toBe(sub);
    expect(projectDir(worktree, repo)).toBe(worktree);
  });
  it("desktop app spare folder in the variable, project in cwd: cwd", () => {
    expect(projectDir(spare, repo)).toBe(repo);
    expect(projectDir(spare, sub)).toBe(sub);
  });
  it("neither in a repository: the variable as before", () => {
    expect(projectDir(spare, root)).toBe(spare);
  });
});
