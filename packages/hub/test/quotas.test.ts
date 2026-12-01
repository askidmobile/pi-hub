import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/log.js";
import { QualityGate } from "../src/quality/quality-gate.js";
import { migrate, openDatabase } from "../src/storage/db.js";
import { Repos } from "../src/storage/repos.js";
import { globToRegExp, overlapWarnings } from "../src/tasks/overlap.js";
import { pickNext } from "../src/tasks/scheduler.js";
import { GitLock } from "../src/workspaces/git.js";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.js";
import { initRepo, tempDir } from "./helpers.js";
import { connect, type Harness, makeHarness, start } from "./task-harness.js";

/** Stage 4 plan phase 4: quotas, round-robin queue, machine-wide check lock, file overlap. */

const q = (id: string, s: string, p = "p1") => ({ id, owner_session_id: s, project_id: p });
const r = (s: string, p = "p1") => ({ owner_session_id: s, project_id: p });

describe("pickNext (FR-307)", () => {
  const limits = { hub: 4, project: 2, session: 2 };

  it("the oldest task of the least busy session starts first", () => {
    const d = pickNext([q("t1", "A"), q("t2", "A"), q("t3", "B")], [r("A")], limits);
    expect(d.start?.id).toBe("t3");
    expect(d.reasons.get("t1")).toBe("в очереди");
  });

  it("limits of hub, project and session give their reasons", () => {
    expect(pickNext([q("t1", "A")], [r("A"), r("A")], limits).reasons.get("t1")).toBe(
      "лимит проекта 2/2",
    );
    expect(pickNext([q("t1", "A", "p2")], [r("A"), r("A")], limits).reasons.get("t1")).toBe(
      "лимит сессии 2/2",
    );
    const full = [r("A"), r("B", "p2"), r("C", "p3"), r("D", "p4")];
    const d = pickNext([q("t1", "E", "p5")], full, limits);
    expect(d.start).toBe(null);
    expect(d.reasons.get("t1")).toBe("лимит хаба 4/4");
  });

  it("nothing queued: nothing starts", () => {
    expect(pickNext([], [], limits)).toEqual({ start: null, reasons: new Map() });
  });
});

describe("overlapWarnings (FR-320)", () => {
  it("names shared files, at most 5, without lock files and ignored globs", () => {
    const mine = ["src/a.ts", "src/b.ts", "pnpm-lock.yaml", "docs/x.md", "gen/out.js"];
    const w = overlapWarnings(
      mine,
      [
        { id: "t_1", files: ["src/a.ts", "pnpm-lock.yaml"] },
        { id: "t_2", files: ["pnpm-lock.yaml", "sub/package-lock.json"] },
        { id: "t_3", files: ["gen/out.js", "docs/x.md"] },
      ],
      ["gen/**"],
    );
    expect(w).toEqual(["пересечение с t_1: src/a.ts", "пересечение с t_3: docs/x.md"]);
    const many = Array.from({ length: 7 }, (_, i) => `f${i}.ts`);
    expect(overlapWarnings(many, [{ id: "t_9", files: many }])).toEqual([
      "пересечение с t_9: f0.ts, f1.ts, f2.ts, f3.ts, f4.ts и ещё 2",
    ]);
    expect(overlapWarnings(["pnpm-lock.yaml"], [{ id: "t_1", files: ["pnpm-lock.yaml"] }])).toEqual(
      [],
    );
  });

  it("globs: * stays in a directory, ** crosses them", () => {
    expect(globToRegExp("*.md").test("a.md")).toBe(true);
    expect(globToRegExp("*.md").test("d/a.md")).toBe(false);
    expect(globToRegExp("**/*.md").test("d/e/a.md")).toBe(true);
    expect(globToRegExp("gen/**").test("gen/a/b.js")).toBe(true);
  });
});

describe("quotas and overlap on TaskService", () => {
  let dir: ReturnType<typeof tempDir>;
  let h: Harness;
  let repo2: string;
  const settle = async (h: Harness, id: string, status: string, ms = 10_000) => {
    const end = Date.now() + ms;
    while (h.repos.getTask(id)?.status !== status && Date.now() < end)
      await new Promise((res) => setTimeout(res, 25));
    return h.repos.getTask(id)?.status;
  };
  const top = (p: string) =>
    execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: p, encoding: "utf8" }).trim();

  beforeEach(() => {
    dir = tempDir();
    const repo = join(dir.path, "repo");
    mkdirSync(repo);
    initRepo(repo);
    repo2 = join(dir.path, "repo2");
    mkdirSync(repo2);
    initRepo(repo2);
    h = makeHarness(dir.path, {
      repo,
      config: {
        allowed_repos: [top(repo), top(repo2)],
        limits: { max_workers_hub: 4, max_workers_project: 2, max_workers_session: 2 },
      },
    });
  });
  afterEach(async () => {
    await h.service.shutdown();
    dir.cleanup();
  });

  const status = (ids: string[]) => ids.map((id) => h.repos.getTask(id)?.status);

  it("two sessions in two projects: at most 2 per session and project, 4 in all (scenario 3)", async () => {
    const a = await connect(h);
    const { session: b } = await h.sessions.connect({ client: "codex", parent_pid: 2, cwd: repo2 });
    h.sessions.setMode(b.id, "on");
    const ta: string[] = [];
    for (let i = 0; i < 3; i++) ta.push((await start(h, "fake/hang")).task_id);
    const tb: string[] = [];
    for (let i = 0; i < 2; i++)
      tb.push(
        (
          await h.service.start(b.id, {
            task: "x",
            model: "fake/hang",
            repo: repo2,
            base_branch: "main",
          })
        ).task_id,
      );
    await settle(h, tb[1] as string, "running");
    expect(status(ta)).toEqual(["running", "running", "queued"]);
    expect(status(tb)).toEqual(["running", "running"]);
    expect(h.repos.getTask(ta[2] as string)?.queue_reason).toBe("лимит проекта 2/2");
    expect(h.service.status(a).find((t) => t.task_id === ta[2])).toBeTruthy();
  });

  it("round robin: when a slot frees up, the other session of the project goes first", async () => {
    await connect(h);
    const ta: string[] = [];
    for (let i = 0; i < 4; i++) ta.push((await start(h, "fake/hang")).task_id);
    const { session: b } = await h.sessions.connect({
      client: "codex",
      parent_pid: 2,
      cwd: h.repo,
    });
    h.sessions.setMode(b.id, "on");
    const tb = (
      await h.service.start(b.id, {
        task: "y",
        model: "fake/hang",
        repo: h.repo,
        base_branch: "main",
      })
    ).task_id;
    await settle(h, ta[1] as string, "running");
    expect(h.repos.getTask(tb)?.status).toBe("queued");
    await h.service.cancel(h.sessionId, ta[0] as string);
    expect(await settle(h, tb, "running")).toBe("running");
    expect(status(ta.slice(2))).toEqual(["queued", "queued"]);
    expect(h.repos.getTask(tb)?.queue_reason).toBe(null);
  });

  it("a task changing a file of an unmerged done task gets an overlap warning", async () => {
    await connect(h);
    const first = await start(h, "fake/success");
    expect(await settle(h, first.task_id, "done")).toBe("done");
    const second = await start(h, "fake/success");
    expect(await settle(h, second.task_id, "done")).toBe("done");
    const env = await h.service.result(h.sessionId, second.task_id);
    expect(env.warnings).toContain(`пересечение с ${first.task_id}: hello.txt`);
    const firstEnv = await h.service.result(h.sessionId, first.task_id);
    expect(firstEnv.warnings.join("\n")).not.toContain("пересечение");
  });
});

describe("build_lock: machine (FR-321)", () => {
  let dir: ReturnType<typeof tempDir>;
  beforeEach(() => {
    dir = tempDir();
  });
  afterEach(() => dir.cleanup());

  async function twoChecks(buildLock: "project" | "machine") {
    const db = openDatabase(join(dir.path, `${buildLock}.db`));
    migrate(db);
    const repos = new Repos(db);
    const wm = new WorkspaceManager(join(dir.path, `wt-${buildLock}`), new GitLock());
    const gate = new QualityGate({
      wm,
      repos,
      logsDir: join(dir.path, "logs"),
      logger: createLogger({ file: join(dir.path, "hub.log"), level: "debug" }),
      buildLock,
    });
    // the command fails if another check holds the shared directory at the same time
    const lockDir = join(dir.path, `busy-${buildLock}`);
    const project = {
      quality: {
        test: `mkdir "${lockDir}" && sleep 0.5 && rmdir "${lockDir}"`,
        timeout_minutes: 1,
      },
    };
    const run = (name: string) => {
      const repo = join(dir.path, `${buildLock}-${name}`);
      mkdirSync(repo);
      initRepo(repo);
      const base = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
      return gate.check({
        taskId: `t_${name}`,
        projectId: repos.upsertProject(repo, null).id,
        repoRoot: repo,
        worktree: repo,
        baseCommit: base,
        project,
        attempt: 1,
        round: 1,
      });
    };
    const results = await Promise.all([run("a"), run("b")]);
    db.close();
    return results.map((x) => x.status);
  }

  it("machine: checks of two projects never overlap", async () => {
    expect(await twoChecks("machine")).toEqual(["PASS", "PASS"]);
  });

  it("project: checks of two projects run at the same time", async () => {
    expect(await twoChecks("project")).toContain("FAIL");
  });
});
