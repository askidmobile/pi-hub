import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FINISHED_VISIBLE_MS } from "../src/tasks/board.js";
import { GitLock } from "../src/workspaces/git.js";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.js";
import { tempDir } from "./helpers.js";
import { connect, git, type Harness, makeHarness, start } from "./task-harness.js";

describe("worktree sweep of finished tasks (ADR-0016 addendum)", () => {
  let dir: ReturnType<typeof tempDir>;
  let h: Harness;
  beforeEach(async () => {
    dir = tempDir();
    h = makeHarness(dir.path);
    await connect(h);
  });
  afterEach(async () => {
    await h.service.shutdown();
    dir.cleanup();
  });

  async function finished(): Promise<{ id: string; path: string }> {
    const s = await start(h);
    expect((await h.service.waitFor(h.sessionId, s.task_id, 15_000)).status).toBe("done");
    const path = h.repos.getTask(s.task_id)?.worktree_path as string;
    expect(existsSync(path)).toBe(true);
    return { id: s.task_id, path };
  }

  it("a fresh unmerged task keeps its worktree; after the merge it goes, the branch stays", async () => {
    const t = await finished();
    expect(await h.service.sweepWorktrees()).toEqual([]);
    expect(existsSync(t.path)).toBe(true);

    git(h.repo, "merge", "-q", "--no-edit", `pi/${t.id}`);
    expect(await h.service.sweepWorktrees()).toEqual([{ task_id: t.id, reason: "merged" }]);
    expect(existsSync(t.path)).toBe(false);
    expect(git(h.repo, "branch", "--list", `pi/${t.id}`)).toContain(`pi/${t.id}`);
    expect(git(h.repo, "worktree", "list")).not.toContain(t.id);
    // the result still lists the files, read from the branch
    expect((await h.service.result(h.sessionId, t.id)).changed_files).toEqual(["hello.txt"]);
  });

  it("an unmerged task loses its worktree once it left the board; uncommitted changes keep it", async () => {
    const a = await finished();
    const b = await finished();
    writeFileSync(join(b.path, "draft.txt"), "not committed\n");
    const later = Date.now() + FINISHED_VISIBLE_MS + 60_000;
    expect(await h.service.sweepWorktrees(later)).toEqual([{ task_id: a.id, reason: "finished" }]);
    expect(existsSync(a.path)).toBe(false);
    expect(existsSync(b.path)).toBe(true);
    expect(h.repos.getTask(b.id)?.worktree_dirty).toBe(1);
    // a merge does not remove it either
    git(h.repo, "merge", "-q", "--no-edit", `pi/${b.id}`);
    expect(await h.service.sweepWorktrees(later)).toEqual([]);
    expect(existsSync(b.path)).toBe(true);
  });

  it("a dirty task without an owner stays on the board and in the adopt line until committed", async () => {
    const t = await finished();
    writeFileSync(join(t.path, "draft.txt"), "not committed\n");
    const later = Date.now() + FINISHED_VISIBLE_MS + 60_000;
    await h.service.sweepWorktrees(later);
    const owner = h.sessionId;
    h.repos.markDisconnected(owner, new Date(later - 1).toISOString());
    const other = await connect(h);
    expect(h.service.ownerlessFooter(other, later)).toBe(
      `задачи без владельца: ${t.id} (правки не закоммичены) — забрать через adopt`,
    );
    expect((await h.service.board(other)).map((r) => r.task_id)).toEqual([t.id]);

    // the changes get committed: the task is clean, leaves the board and its worktree goes
    git(t.path, "add", "-A");
    git(t.path, "commit", "-q", "-m", "draft");
    expect(await h.service.sweepWorktrees(later)).toEqual([{ task_id: t.id, reason: "finished" }]);
    expect(h.repos.getTask(t.id)?.worktree_dirty).toBe(0);
  });

  it("after the worktree was removed by hand, result reads the branch and a resume reuses it", async () => {
    const t = await finished();
    const tip = git(h.repo, "rev-parse", `pi/${t.id}`);
    git(h.repo, "worktree", "remove", "--force", t.path);
    expect((await h.service.result(h.sessionId, t.id)).changed_files).toEqual(["hello.txt"]);

    // what `send` does before the worker starts: the worktree comes back on the old branch
    const ws = await new WorkspaceManager(new GitLock()).create({
      taskId: t.id,
      repoRoot: realpathSync(h.repo),
      existingPath: t.path,
      baseBranch: "main",
    });
    expect(ws.path).toBe(t.path);
    expect(git(t.path, "rev-parse", "HEAD")).toBe(tip);
    expect(git(t.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(`pi/${t.id}`);
  });
});
