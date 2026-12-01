import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultExtensionPath } from "../src/assets.js";
import { type DaemonHandle, startDaemon } from "../src/daemon.js";
import { FAKE_WORKER, initRepo, tempDir } from "./helpers.js";
import { makeHarness } from "./task-harness.js";

/**
 * Stage 4 plan phase 2 (FR-311, FR-303): a session survives a dropped socket and a hub restart;
 * a shim that stays away longer than the grace period leaves its session disconnected.
 * SDK client -> real pi-hub-shim (dist) -> in-process daemon -> fake worker.
 */
const SHIM = fileURLToPath(new URL("../../shim/dist/index.js", import.meta.url));
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const parse = (r: Awaited<ReturnType<Client["callTool"]>>) =>
  JSON.parse((r.content as { text: string }[])[0]?.text ?? "null");
const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return cond();
};

/** Runs `pi-hub-shim hook stop` as a client would; this test process is the «agent». */
function runHook(
  home: string,
  input: Record<string, unknown>,
): Promise<{ code: number | null; stdout: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SHIM, "hook", "stop"], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", PI_HUB_HOME: home },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let stdout = "";
    child.stdout.on("data", (b: Buffer) => {
      stdout += b.toString("utf8");
    });
    child.on("close", (code) => resolve({ code, stdout, ms: Date.now() - started }));
    child.stdin.end(JSON.stringify(input));
  });
}

describe("session survives a dropped socket and a hub restart (stage 4 FR-311)", () => {
  let dir: ReturnType<typeof tempDir>;
  let home: string;
  let repo: string;
  let hub: DaemonHandle;
  const clients: Client[] = [];
  /** Texts of the first answer a senior got (the footer comes with it, FR-305). */
  let firstAnswer: string[] = [];

  beforeEach(async () => {
    dir = tempDir();
    home = join(dir.path, "h");
    repo = join(dir.path, "repo");
    mkdirSync(repo);
    initRepo(repo);
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, "config.yaml"),
      JSON.stringify({
        allowed_repos: [git(repo, "rev-parse", "--show-toplevel")],
        roles: { code: { model: "fake/hang" } },
        default_role: "code",
        pi: {
          bin: process.execPath,
          bin_args: [FAKE_WORKER],
          extension_path: defaultExtensionPath(),
        },
        clients: { "claude-code": { tool_list: "static", max_wait_sec: 3 } },
        limits: { disconnect_grace_seconds: 1 },
      }),
    );
    hub = await startDaemon({ PI_HUB_HOME: home });
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => undefined);
    await hub.close();
    dir.cleanup();
  });

  async function senior(): Promise<Client> {
    const client = new Client({ name: "test-senior", version: "0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [SHIM, "--client", "claude-code"],
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          PI_HUB_HOME: home,
          PI_HUB_PROJECT_DIR: repo,
          // The test owns the daemon: the shim must not start another one.
          PI_HUB_SERVE_COMMAND: JSON.stringify([process.execPath, "-e", ""]),
        },
        cwd: repo,
      }),
    );
    clients.push(client);
    const on = await client.callTool({ name: "architect_mode", arguments: { mode: "on" } });
    firstAnswer = (on.content as { text: string }[]).map((x) => x.text);
    return client;
  }

  const sessionRow = (id: string) => {
    const db = new DatabaseSync(join(home, "hub.db"), { readOnly: true });
    try {
      return db.prepare("SELECT disconnected_at FROM senior_sessions WHERE id = ?").get(id) as {
        disconnected_at: string | null;
      };
    } finally {
      db.close();
    }
  };

  it("a dropped socket: the wait in flight is answered on the reconnected socket", async () => {
    const c = await senior();
    const { task_id } = parse(
      await c.callTool({ name: "start", arguments: { task: "x", repo, base_branch: "main" } }),
    );
    const [sessionId] = [...hub.hosts.keys()];
    const waiting = c.callTool({ name: "wait", arguments: { task_id, timeout: 2 } });
    await new Promise((r) => setTimeout(r, 300));
    hub.hosts.get(sessionId as string)?.dropSocket();
    const r = parse(await waiting);
    expect(r).toMatchObject({ task_id, status: "running" });
    expect([...hub.hosts.keys()]).toEqual([sessionId]);
    expect(await until(() => hub.hosts.get(sessionId as string)?.attached === true)).toBe(true);
    // the reconnect came inside the grace period: the session never became ownerless
    await new Promise((r) => setTimeout(r, 1300));
    expect(sessionRow(sessionId as string).disconnected_at).toBe(null);
  });

  it("a hub restart: the same session by token, the call in flight does not hang, the next one works", async () => {
    const c = await senior();
    const { task_id } = parse(
      await c.callTool({ name: "start", arguments: { task: "x", repo, base_branch: "main" } }),
    );
    const [sessionId] = [...hub.hosts.keys()];
    const waiting = c.callTool({ name: "wait", arguments: { task_id, timeout: 3 } });
    await new Promise((r) => setTimeout(r, 300));
    await hub.close();
    hub = await startDaemon({ PI_HUB_HOME: home });
    // A clean stop answers the wait itself; a crash is answered by the shim with an error
    // (shim session.test.ts). Either way the call does not hang.
    const answered = await waiting.then(
      (r) => parse(r),
      (e: Error) => e.message,
    );
    expect(answered).toBeTruthy();
    expect(await until(() => hub.hosts.get(sessionId as string)?.attached === true)).toBe(true);
    const status = parse(await c.callTool({ name: "status", arguments: {} }));
    expect(status.tasks.map((t: { task_id: string }) => t.task_id)).toContain(task_id);
    expect([...hub.hosts.keys()]).toEqual([sessionId]);
  });

  it("a hub restart with an open question: the task and its question stay with the session", async () => {
    const c = await senior();
    const { task_id } = parse(
      await c.callTool({
        name: "start",
        arguments: { task: "x", repo, base_branch: "main", model: "fake/ask" },
      }),
    );
    const asked = parse(await c.callTool({ name: "wait", arguments: { task_id, timeout: 3 } }));
    expect(asked).toMatchObject({ status: "needs_input" });
    const [sessionId] = [...hub.hosts.keys()];
    await hub.close();
    hub = await startDaemon({ PI_HUB_HOME: home });
    expect(await until(() => hub.hosts.get(sessionId as string)?.attached === true)).toBe(true);
    const after = await c.callTool({ name: "wait", arguments: { task_id, timeout: 1 } });
    const text = (after.content as { text: string }[]).map((x) => x.text).join("\n");
    expect(text).toContain(task_id);
    expect(text).toMatch(/question|вопрос/i);
    expect(sessionRow(sessionId as string).disconnected_at).toBe(null);
    // the hook of the same session blocks with the question the hook has not shown yet
    await new Promise((r) => setTimeout(r, 200));
    expect(JSON.parse((await runHook(home, { cwd: repo })).stdout).reason).toContain(task_id);
  });

  it("the next window sees the closed window's task on the board and in the footer, and adopts it (FR-301, FR-304, FR-305)", async () => {
    const a = await senior();
    const { task_id } = parse(
      await a.callTool({ name: "start", arguments: { task: "x", repo, base_branch: "main" } }),
    );
    await a.close();
    clients.splice(0);
    const [aId] = [...hub.hosts.keys()];
    expect(await until(() => sessionRow(aId as string).disconnected_at !== null, 4000)).toBe(true);

    const b = await senior();
    const st = await b.callTool({ name: "status", arguments: {} });
    const texts = (st.content as { text: string }[]).map((x) => x.text);
    expect(JSON.parse(texts[0] as string).project).toEqual([
      expect.objectContaining({ task_id, owner: "disconnected", client: "claude-code" }),
    ]);
    // the footer came with the first answer after connecting, and not again within 10 minutes
    expect(firstAnswer).toContain(`задачи без владельца: ${task_id} — забрать через adopt`);
    expect(texts.join("\n")).not.toContain("задачи без владельца");
    const adopted = parse(await b.callTool({ name: "adopt", arguments: { task_id } }));
    expect(adopted).toMatchObject({ task_id, status: "running", from_client: "claude-code" });
    const mine = parse(await b.callTool({ name: "status", arguments: {} }));
    expect(mine.tasks.map((t: { task_id: string }) => t.task_id)).toEqual([task_id]);
    expect(mine.project).toBeUndefined();
  });

  it("the hook asks its own shim (stage 4 FR-309): once, not while the client continues, logged as local", async () => {
    const c = await senior();
    const { task_id } = parse(
      await c.callTool({
        name: "start",
        arguments: { task: "x", repo, base_branch: "main", model: "fake/ask" },
      }),
    );
    expect(
      parse(await c.callTool({ name: "wait", arguments: { task_id, timeout: 3 } })),
    ).toMatchObject({
      status: "needs_input",
    });
    const sock = join(home, "run", `${process.pid}.sock`);
    expect(await until(() => existsSync(sock))).toBe(true);
    expect((await runHook(home, { cwd: repo, stop_hook_active: true })).stdout).toBe("");
    const blocked = JSON.parse((await runHook(home, { cwd: repo })).stdout);
    expect(blocked).toMatchObject({ decision: "block" });
    expect(blocked.reason).toContain(task_id);
    expect((await runHook(home, { cwd: repo })).stdout).toBe("");
    const log = readFileSync(join(home, "logs", "hooks.log"), "utf8");
    expect(log).toContain('"via":"local"');
    expect(log).toContain('"via":"shim"'); // the hub recorded what the shim showed
    // a hub restart does not bring the shown question back
    await hub.close();
    hub = await startDaemon({ PI_HUB_HOME: home });
    expect(await until(() => [...hub.hosts.values()].some((h) => h.attached))).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    expect((await runHook(home, { cwd: repo })).stdout).toBe("");
  });

  it("after adopt the question blocks the new owner's hook (FR-304, FR-309)", async () => {
    const a = await senior();
    const { task_id } = parse(
      await a.callTool({
        name: "start",
        arguments: { task: "x", repo, base_branch: "main", model: "fake/ask" },
      }),
    );
    expect(
      parse(await a.callTool({ name: "wait", arguments: { task_id, timeout: 3 } })),
    ).toMatchObject({
      status: "needs_input",
    });
    const [aId] = [...hub.hosts.keys()];
    await a.close();
    clients.splice(0);
    expect(await until(() => sessionRow(aId as string).disconnected_at !== null, 4000)).toBe(true);
    const b = await senior();
    expect((await runHook(home, { cwd: repo })).stdout).toBe(""); // not b's question yet
    parse(await b.callTool({ name: "adopt", arguments: { task_id } }));
    await new Promise((r) => setTimeout(r, 200));
    const blocked = JSON.parse((await runHook(home, { cwd: repo })).stdout);
    expect(blocked.reason).toContain(task_id);
  });

  it("a stale shim socket: the hook falls back to the hub", async () => {
    const c = await senior();
    const { task_id } = parse(
      await c.callTool({
        name: "start",
        arguments: { task: "x", repo, base_branch: "main", model: "fake/ask" },
      }),
    );
    await c.callTool({ name: "wait", arguments: { task_id, timeout: 3 } });
    const sock = join(home, "run", `${process.pid}.sock`);
    expect(await until(() => existsSync(sock))).toBe(true);
    rmSync(sock);
    writeFileSync(sock, "not a socket");
    const blocked = await runHook(home, { cwd: repo });
    expect(JSON.parse(blocked.stdout).reason).toContain(task_id);
  });

  it("a shim that does not come back: the session is disconnected after the grace period", async () => {
    const c = await senior();
    const [sessionId] = [...hub.hosts.keys()];
    await c.close();
    clients.splice(0);
    expect(sessionRow(sessionId as string).disconnected_at).toBe(null);
    expect(await until(() => sessionRow(sessionId as string).disconnected_at !== null, 4000)).toBe(
      true,
    );
    expect(hub.hosts.get(sessionId as string)?.connected).toBe(false);
  });
});

describe("session identity: token, never PID (stage 4 FR-311, D-311)", () => {
  let dir: ReturnType<typeof tempDir>;
  beforeEach(() => {
    dir = tempDir();
  });
  afterEach(() => dir.cleanup());

  it("same PID without a token is a new session; the token brings the old one back", async () => {
    const h = makeHarness(dir.path);
    const first = await h.sessions.connect({
      client: "claude-code",
      parent_pid: 4242,
      cwd: h.repo,
    });
    expect(first).toMatchObject({ resumed: false });
    expect(first.token.length).toBeGreaterThan(20);
    expect(first.session.token_hash).toBe(null); // read before the hash was stored
    expect(h.repos.getSession(first.session.id)?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(h.repos.getSession(first.session.id)?.token_hash).not.toContain(first.token);

    const samePid = await h.sessions.connect({
      client: "claude-code",
      parent_pid: 4242,
      cwd: h.repo,
    });
    expect(samePid.session.id).not.toBe(first.session.id);
    expect(samePid.resumed).toBe(false);

    const back = await h.sessions.connect({
      client: "claude-code",
      parent_pid: 9999,
      cwd: h.repo,
      token: first.token,
    });
    expect(back).toMatchObject({ resumed: true, token: first.token });
    expect(back.session.id).toBe(first.session.id);

    const otherClient = await h.sessions.connect({
      client: "codex",
      parent_pid: 1,
      cwd: h.repo,
      token: first.token,
    });
    expect(otherClient.session.id).not.toBe(first.session.id);
    const unknown = await h.sessions.connect({
      client: "claude-code",
      parent_pid: 1,
      cwd: h.repo,
      token: "nope",
    });
    expect(unknown.resumed).toBe(false);
    await h.service.shutdown();
  });
});
