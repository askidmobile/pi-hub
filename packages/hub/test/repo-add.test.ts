import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo } from "../src/cli/repo.js";
import { loadHubConfig, watchAllowedRepos } from "../src/config/load.js";
import { initRepo, tempDir } from "./helpers.js";

/** `pi-hub repo add` and a running daemon that picks the new project up without a restart. */
describe("pi-hub repo add", () => {
  let dir: ReturnType<typeof tempDir>;
  let file: string;
  let repo: string;
  beforeEach(() => {
    dir = tempDir();
    file = join(dir.path, "config.yaml");
    repo = join(dir.path, "app");
    mkdirSync(repo);
    initRepo(repo);
    writeFileSync(
      file,
      "# my hub\nallowed_repos:\n  - ~/Projects/old # keep\ndefault_role: code\n",
    );
  });
  afterEach(() => dir.cleanup());

  it("adds the git root of a subfolder, keeps comments, a second call changes nothing", async () => {
    mkdirSync(join(repo, "src"));
    const r = await addRepo(file, join(repo, "src"));
    expect(r).toMatchObject({ ok: true, added: true });
    const text = readFileSync(file, "utf8");
    expect(text).toContain("# my hub");
    expect(text).toContain("~/Projects/old # keep");
    const root = r.ok ? r.repoRoot : "";
    expect(loadHubConfig(file).allowed_repos).toContain(root);
    expect(await addRepo(file, repo)).toMatchObject({ ok: true, added: false });
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("creates allowed_repos when the config has none; refuses a folder outside git", async () => {
    writeFileSync(file, "default_role: code\n");
    expect(await addRepo(file, repo)).toMatchObject({ ok: true, added: true });
    expect(loadHubConfig(file).allowed_repos).toHaveLength(1);
    const plain = join(dir.path, "plain");
    mkdirSync(plain);
    expect(await addRepo(file, plain)).toMatchObject({ ok: false });
  });

  it("a running daemon sees the new project without a restart; a broken file keeps the list", async () => {
    const config = loadHubConfig(file);
    watchAllowedRepos(config, file);
    expect(config.allowed_repos).toHaveLength(1);
    const r = await addRepo(file, repo);
    utimesSync(file, new Date(), new Date(Date.now() + 2000)); // a distinct mtime on coarse clocks
    expect(config.allowed_repos).toContain(r.ok ? r.repoRoot : "?");
    writeFileSync(file, "allowed_repos: [unclosed\n");
    utimesSync(file, new Date(), new Date(Date.now() + 4000));
    expect(config.allowed_repos).toHaveLength(2);
  });
});
