import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NotifyEvent } from "../src/notify/notifier.js";
import { Notifier } from "../src/notify/notifier.js";
import type { BoardTaskRow } from "../src/storage/repos.js";
import { boardRows, MAX_LINE_BYTES, ownerlessLine, startLine } from "../src/tasks/board.js";
import { tempDir } from "./helpers.js";
import { connect, type Harness, makeHarness, start } from "./task-harness.js";

/** Stage 4 plan phase 3: project board, rights, adopt, orphans (FR-301…FR-306, FR-322). */

const row = (over: Partial<BoardTaskRow>): BoardTaskRow =>
  ({
    id: "t_0001",
    owner_session_id: "s_other",
    owner_client: "codex",
    owner_disconnected_at: null,
    status: "running",
    task_text: "Добавить эндпоинт /users с валидацией",
    created_at: new Date().toISOString(),
    finished_at: null,
    queue_reason: null,
    ...over,
  }) as BoardTaskRow;

describe("board lines (pure)", () => {
  it("startLine: other sessions' active tasks only, ≤ 300 bytes, «и ещё N» after 5", () => {
    expect(startLine([row({ owner_session_id: "s_me" })], "s_me")).toBe(null);
    expect(startLine([row({ status: "done" })], "s_me")).toBe(null);
    const one = startLine([row({})], "s_me") as string;
    expect(one).toMatch(/^в проекте уже идут: t_0001 \(codex, running\) «Добавить эндпоинт/);
    const many = Array.from({ length: 9 }, (_, i) =>
      row({ id: `t_00${10 + i}`, task_text: "очень длинный текст задачи ".repeat(10) }),
    );
    const line = startLine(many, "s_me") as string;
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(MAX_LINE_BYTES);
    expect(line).toMatch(/и ещё \d+$/);
  });

  it("boardRows: active tasks of others and recent finished ones of disconnected owners", () => {
    const gone = new Date(Date.now() - 60_000).toISOString();
    const rows = [
      row({ id: "t_1" }),
      row({ id: "t_2", owner_session_id: "s_me" }),
      row({ id: "t_3", status: "done", finished_at: new Date().toISOString() }),
      row({
        id: "t_4",
        status: "done",
        owner_disconnected_at: gone,
        finished_at: new Date().toISOString(),
      }),
      row({ id: "t_5", status: "queued", queue_reason: "лимит проекта 2/2" }),
      row({
        id: "t_6",
        status: "failed",
        owner_disconnected_at: gone,
        finished_at: "2020-01-01T00:00:00Z",
      }),
    ];
    expect(boardRows(rows, "s_me")).toEqual([
      expect.objectContaining({ task_id: "t_1", owner: "other", client: "codex" }),
      expect.objectContaining({ task_id: "t_4", owner: "disconnected" }),
      expect.objectContaining({ task_id: "t_5", queue_reason: "лимит проекта 2/2" }),
    ]);
  });

  it("ownerlessLine: tasks of disconnected owners, ≤ 300 bytes", () => {
    const gone = new Date().toISOString();
    expect(ownerlessLine([row({})], "s_me")).toBe(null);
    const rows = Array.from({ length: 40 }, (_, i) =>
      row({ id: `t_${1000 + i}`, owner_disconnected_at: gone, status: "needs_input" }),
    );
    const line = ownerlessLine(rows, "s_me") as string;
    // a finished task needs no new owner: its result is open to the project
    const done = row({ owner_disconnected_at: gone, status: "done", finished_at: gone });
    expect(ownerlessLine([done], "s_me")).toBe(null);
    expect(line).toMatch(/^задачи без владельца: t_1000, t_1001/);
    expect(line).toMatch(/ — забрать через adopt$/);
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(MAX_LINE_BYTES);
  });
});

describe("sessions of one project (TaskService)", () => {
  let dir: ReturnType<typeof tempDir>;
  let h: Harness;
  const events: NotifyEvent[] = [];
  const notifier = new Notifier("/dev/null", null);
  notifier.send = (e) => void events.push(e);

  beforeEach(() => {
    dir = tempDir();
    events.length = 0;
    h = makeHarness(dir.path, { notifier, maxWorkers: 4, config: { orphan_after_minutes: 30 } });
  });
  afterEach(async () => {
    await h.service.shutdown();
    dir.cleanup();
  });

  const settle = async (taskId: string, status: string, ms = 8000) => {
    const end = Date.now() + ms;
    while (h.repos.getTask(taskId)?.status !== status && Date.now() < end)
      await new Promise((r) => setTimeout(r, 25));
    return h.repos.getTask(taskId)?.status;
  };

  async function second(client: "codex" | "claude-code" = "codex"): Promise<string> {
    const { session } = await h.sessions.connect({ client, parent_pid: 7, cwd: h.repo });
    h.sessions.setMode(session.id, "on");
    return session.id;
  }

  it("board, start line and rights on a neighbour's task (FR-301, FR-302)", async () => {
    const a = await connect(h);
    const t = await start(h, "fake/hang");
    const b = await second();
    const board = await h.service.board(b);
    expect(board).toEqual([
      expect.objectContaining({ task_id: t.task_id, client: "claude-code", owner: "other" }),
    ]);
    expect(await h.service.board(a)).toEqual([]);

    const s = await h.service.start(b, {
      task: "Second",
      model: "fake/hang",
      repo: h.repo,
      base_branch: "main",
    });
    expect(s.in_project).toMatch(new RegExp(`^в проекте уже идут: ${t.task_id} \\(claude-code, `));

    const env = await h.service.result(b, t.task_id);
    expect(env.task_id).toBe(t.task_id);
    await expect(h.service.send(b, t.task_id, "hi")).rejects.toThrow(
      /другой сессии \(claude-code\).*adopt/,
    );
    await expect(h.service.cancel(b, t.task_id)).rejects.toThrow(/adopt/);
    expect(() => h.service.waitFor(b, t.task_id, 10)).toThrow(/adopt/);
    expect(() => h.service.adopt(b, t.task_id)).toThrow(/подключён/);
  });

  it("a session without a project (Antigravity): board by repo, tasks marked with their repo (spec D-C12, FR-C17)", async () => {
    await connect(h);
    const t = await start(h, "fake/hang");
    const outside = tempDir("pihub-ag-");
    try {
      const { session } = await h.sessions.connect({
        client: "antigravity",
        parent_pid: 8,
        cwd: outside.path,
      });
      expect(session.project_id).toBe(null);
      h.sessions.setMode(session.id, "on");
      expect(await h.service.board(session.id)).toEqual([]);
      expect(await h.service.board(session.id, h.repo)).toEqual([
        expect.objectContaining({ task_id: t.task_id, owner: "other", client: "claude-code" }),
      ]);
      await expect(h.service.board(session.id, outside.path)).rejects.toThrow(/не git/);
      const own = await h.service.start(session.id, {
        task: "Own",
        model: "fake/hang",
        repo: h.repo,
        base_branch: "main",
      });
      const rows = h.service.status(session.id);
      expect(rows).toEqual([expect.objectContaining({ task_id: own.task_id })]);
      expect(rows[0]?.repo).toBe(
        h.repos.getProject(h.repos.getTask(own.task_id)?.project_id ?? "")?.repo_root,
      );
      // a session with a project gets no repo marker
      expect(
        h.service.status(h.repos.getTask(t.task_id)?.owner_session_id ?? "")[0]?.repo,
      ).toBeUndefined();
    } finally {
      outside.cleanup();
    }
  });

  it("a task of another project is invisible", async () => {
    await connect(h);
    const t = await start(h, "fake/hang");
    const p = h.repos.upsertProject("/elsewhere", null);
    const stranger = h.repos.createSession({
      client: "codex",
      parent_pid: 1,
      project_id: p.id,
      mode: "on",
    });
    expect(await h.service.board(stranger.id)).toEqual([]);
    await expect(h.service.result(stranger.id, t.task_id)).rejects.toThrow(/не найдена/);
  });

  it("adopt with an open question: the question comes to the new owner; a second adopt loses", async () => {
    const a = await connect(h);
    const t = await start(h, "fake/ask");
    expect(await settle(t.task_id, "needs_input")).toBe("needs_input");
    const b = await second();
    const c = await second("claude-code");
    h.repos.markDisconnected(a, new Date().toISOString());

    expect((await h.service.board(b))[0]).toMatchObject({
      task_id: t.task_id,
      owner: "disconnected",
    });
    expect(h.service.ownerlessFooter(b)).toBe(
      `задачи без владельца: ${t.task_id} — забрать через adopt`,
    );
    expect(h.service.ownerlessFooter(b)).toBe(null); // not again within 10 minutes
    expect(h.service.ownerlessFooter(b, Date.now() + 11 * 60_000)).toMatch(/задачи без владельца/);

    const r = h.service.adopt(b, t.task_id);
    expect(r).toMatchObject({
      task_id: t.task_id,
      status: "needs_input",
      from_client: "claude-code",
    });
    expect(r.question?.question).toBeTruthy();
    expect(() => h.service.adopt(c, t.task_id)).toThrow(/подключён/); // b is connected now
    expect(h.service.pendingQuestions(b)).toEqual([{ task_id: t.task_id, count: 1 }]);
    expect(h.service.pendingQuestions(a)).toEqual([]);
    expect(h.service.waitResult(b, t.task_id).question).toBeTruthy();
    await h.service.send(b, t.task_id, "port 8443");
    expect(await settle(t.task_id, "done")).toBe("done");
    expect(h.repos.getTask(t.task_id)).toMatchObject({
      owner_session_id: b,
      adopted_from_session_id: a,
    });
  });

  it("orphaned after orphan_after_minutes, notified once; adopt returns it with its question", async () => {
    const a = await connect(h);
    const t = await start(h, "fake/ask");
    expect(await settle(t.task_id, "needs_input")).toBe("needs_input");
    const running = await start(h, "fake/hang");
    const goneAt = Date.now();
    h.repos.markDisconnected(a, new Date(goneAt).toISOString());

    expect(h.service.sweepOwnership(goneAt + 29 * 60_000)).toEqual([]);
    expect(h.service.sweepOwnership(goneAt + 31 * 60_000)).toEqual([t.task_id]);
    expect(h.repos.getTask(t.task_id)).toMatchObject({
      status: "orphaned",
      status_before_orphan: "needs_input",
    });
    expect(h.repos.getTask(running.task_id)?.status).not.toBe("orphaned"); // running tasks keep running
    expect(h.service.sweepOwnership(goneAt + 40 * 60_000)).toEqual([]);
    const orphanEvents = events.filter((e) => e.kind === "orphaned");
    expect(orphanEvents).toEqual([expect.objectContaining({ task_id: t.task_id })]);
    expect(orphanEvents[0]?.text).toContain(`/workers adopt ${t.task_id}`);

    const b = await second();
    const r = h.service.adopt(b, t.task_id);
    expect(r.status).toBe("needs_input");
    expect(r.question).toBeTruthy();
    expect(h.repos.getTask(t.task_id)?.status_before_orphan).toBe(null);
  });

  it("a long-waiting question is notified once (FR-322)", async () => {
    await connect(h);
    const t = await start(h, "fake/ask");
    expect(await settle(t.task_id, "needs_input")).toBe("needs_input");
    h.service.sweepOwnership(Date.now() + 16 * 60_000);
    h.service.sweepOwnership(Date.now() + 20 * 60_000);
    expect(events.filter((e) => e.kind === "question_waiting")).toEqual([
      expect.objectContaining({ task_id: t.task_id }),
    ]);
  });
});
