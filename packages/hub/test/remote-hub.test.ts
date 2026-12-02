import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultExtensionPath } from "../src/assets.js";
import { explainSsh, remoteChecks } from "../src/cli/remote.js";
import { type DaemonHandle, startDaemon } from "../src/daemon.js";
import { FAKE_WORKER, initRepo, shimSocketPath, tempDir } from "./helpers.js";

/**
 * Stage 4 plan phase 6: a hub on a «build-box» reached through ssh (scenario 4, FR-308,
 * FR-310, FR-312, FR-323). ssh is a stand-in (`PI_HUB_SSH`): it runs the remote command
 * locally with the build-box's own `PI_HUB_HOME`. The laptop and the build-box have separate
 * clones of one bare remote, named differently (`file://…` and a plain path).
 */
const SHIM = fileURLToPath(new URL("../../shim/dist/index.js", import.meta.url));
const HUB_CLI = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const parse = (r: Awaited<ReturnType<Client["callTool"]>>) =>
  JSON.parse((r.content as { text: string }[])[0]?.text ?? "null");
const text = (r: Awaited<ReturnType<Client["callTool"]>>) =>
  (r.content as { text: string }[])[0]?.text ?? "";

/** ssh stand-in: skips `-o x` / `-p n`, takes the host, runs the rest as a shell command. */
const FAKE_SSH = `
import { spawn } from "node:child_process";
const a = process.argv.slice(2);
let i = 0;
while (a[i] === "-o" || a[i] === "-p") i += 2;
if (process.env.FAKE_SSH_FAIL) {
  process.stderr.write("Permission denied (publickey,password).\\n");
  process.exit(255);
}
const child = spawn("sh", ["-c", a.slice(i + 1).join(" ")], {
  stdio: "inherit",
  env: { ...process.env, PI_HUB_HOME: process.env.FAKE_REMOTE_HOME },
});
child.on("exit", (c) => process.exit(c ?? 1));
`;

function runHook(home: string): Promise<{ stdout: string; ms: number }> {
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
    child.on("close", () => resolve({ stdout, ms: Date.now() - started }));
    child.stdin.end(JSON.stringify({ cwd: "/" }));
  });
}

describe("remote hub through ssh (stage 4 scenario 4)", () => {
  let dir: ReturnType<typeof tempDir>;
  let bare: string;
  let laptop: string;
  let buildbox: string;
  let local: string; // PI_HUB_HOME of the laptop
  let remote: string; // PI_HUB_HOME of the build-box
  let fakeSsh: string;
  let hub: DaemonHandle | undefined;
  const clients: Client[] = [];

  const sshEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    PI_HUB_SSH: JSON.stringify([process.execPath, fakeSsh]),
    FAKE_REMOTE_HOME: remote,
    // the test owns the build-box daemon: the relay must not start another one
    PI_HUB_SERVE_COMMAND: JSON.stringify([process.execPath, "-e", ""]),
    PI_HUB_COMMAND: JSON.stringify([process.execPath, HUB_CLI]),
    ...extra,
  });

  function writeShimJson(remoteCommand = `'${process.execPath}' '${SHIM}'`): void {
    mkdirSync(local, { recursive: true });
    writeFileSync(
      join(local, "shim.json"),
      JSON.stringify({ remote: "ssh://build-box", remote_command: remoteCommand }),
    );
  }

  async function startHub(allowed: string[]): Promise<DaemonHandle> {
    mkdirSync(remote, { recursive: true });
    writeFileSync(
      join(remote, "config.yaml"),
      JSON.stringify({
        allowed_repos: allowed.map((r) => git(r, "rev-parse", "--show-toplevel")),
        roles: { code: { model: "fake/ask" } },
        default_role: "code",
        pi: {
          bin: process.execPath,
          bin_args: [FAKE_WORKER],
          extension_path: defaultExtensionPath(),
        },
        clients: { "claude-code": { tool_list: "static", max_wait_sec: 3 } },
      }),
    );
    hub = await startDaemon({ PI_HUB_HOME: remote });
    return hub;
  }

  async function senior(extra: Record<string, string> = {}): Promise<Client> {
    const client = new Client({ name: "test-senior", version: "0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [SHIM, "--client", "claude-code"],
        env: sshEnv({ PI_HUB_HOME: local, PI_HUB_PROJECT_DIR: laptop, ...extra }),
        cwd: laptop,
      }),
    );
    clients.push(client);
    return client;
  }

  beforeEach(() => {
    dir = tempDir();
    const seed = join(dir.path, "seed");
    mkdirSync(seed);
    initRepo(seed);
    bare = join(dir.path, "bare.git");
    git(dir.path, "clone", "-q", "--bare", seed, bare);
    laptop = join(dir.path, "laptop");
    buildbox = join(dir.path, "bb");
    git(dir.path, "clone", "-q", `file://${bare}`, laptop);
    git(dir.path, "clone", "-q", bare, buildbox);
    for (const r of [laptop, buildbox]) {
      git(r, "config", "user.name", "Test User");
      git(r, "config", "user.email", "test@example.invalid");
      git(r, "config", "commit.gpgsign", "false");
    }
    local = join(dir.path, "l");
    remote = join(dir.path, "r");
    fakeSsh = join(dir.path, "fake-ssh.mjs");
    writeFileSync(fakeSsh, FAKE_SSH);
    writeShimJson();
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => undefined);
    await hub?.close();
    hub = undefined;
    dir.cleanup();
  });

  it("start → question → hook ≤ 100 ms → answer → done, branch pushed to the shared remote", async () => {
    await startHub([buildbox]);
    const c = await senior();
    expect(
      parse(await c.callTool({ name: "architect_mode", arguments: { mode: "on" } })),
    ).toMatchObject({ mode: "on" });
    const s = parse(
      await c.callTool({
        name: "start",
        // the path is the laptop's: the hub uses its own clone matched by origin
        arguments: { task: "x", repo: laptop, base_branch: "main" },
      }),
    );
    const task = hub?.service.status([...(hub?.hosts.keys() ?? [])][0] as string)[0];
    expect(task?.task_id).toBe(s.task_id);
    expect(
      parse(await c.callTool({ name: "wait", arguments: { task_id: s.task_id, timeout: 3 } })),
    ).toMatchObject({ status: "needs_input" });

    // the hook asks the laptop's shim, the question came over ssh
    expect(existsSync(shimSocketPath(local))).toBe(true);
    const blocked = await runHook(local);
    expect(JSON.parse(blocked.stdout)).toMatchObject({ decision: "block" });
    expect(blocked.stdout).toContain(s.task_id);
    const times: number[] = [];
    for (let i = 0; i < 20; i++) times.push((await runHook(local)).ms);
    times.sort((a, b) => a - b);
    expect(times[18]).toBeLessThanOrEqual(100);

    await c.callTool({ name: "send", arguments: { task_id: s.task_id, message: "B" } });
    let status = "";
    for (let i = 0; i < 10 && status !== "done"; i++)
      status = parse(
        await c.callTool({ name: "wait", arguments: { task_id: s.task_id, timeout: 3 } }),
      ).status;
    expect(status).toBe("done");
    const env = parse(await c.callTool({ name: "result", arguments: { task_id: s.task_id } }));
    expect(env.branch).toBe(`pi/${s.task_id}`);
    expect(env.pushed_to).toBe(bare);
    // worktree in the build-box clone (hub machine path); the branch reached the shared remote
    expect(existsSync(join(buildbox, ".pi-hub", "worktrees", s.task_id, ".git"))).toBe(true);
    expect(git(bare, "rev-parse", `pi/${s.task_id}`)).toBe(
      git(buildbox, "rev-parse", `pi/${s.task_id}`),
    );
  }, 30_000);

  it("a refused git push is a warning; the task is still done", async () => {
    await startHub([buildbox]);
    git(buildbox, "remote", "set-url", "--push", "origin", join(dir.path, "nowhere.git"));
    const c = await senior();
    await c.callTool({ name: "architect_mode", arguments: { mode: "on" } });
    const s = parse(
      await c.callTool({
        name: "start",
        arguments: { task: "x", repo: laptop, base_branch: "main", model: "fake/success" },
      }),
    );
    let status = "";
    for (let i = 0; i < 10 && status !== "done"; i++)
      status = parse(
        await c.callTool({ name: "wait", arguments: { task_id: s.task_id, timeout: 3 } }),
      ).status;
    expect(status).toBe("done");
    const env = parse(await c.callTool({ name: "result", arguments: { task_id: s.task_id } }));
    expect(env.pushed_to).toBeUndefined();
    expect(env.warnings.join("\n")).toContain(`git push ветки pi/${s.task_id} не удался`);
  }, 30_000);

  it("a laptop commit missing from origin: «запушьте ветку»; after a push the task starts from it", async () => {
    await startHub([buildbox]);
    writeFileSync(join(laptop, "new.txt"), "x\n");
    git(laptop, "add", ".");
    git(laptop, "commit", "-q", "-m", "local only");
    const head = git(laptop, "rev-parse", "HEAD");
    const c = await senior();
    await c.callTool({ name: "architect_mode", arguments: { mode: "on" } });
    const refused = await c.callTool({
      name: "start",
      arguments: { task: "x", repo: laptop, base_branch: "main" },
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("запушьте ветку main");
    git(laptop, "push", "-q", "origin", "main");
    const s = parse(
      await c.callTool({
        name: "start",
        arguments: { task: "x", repo: laptop, base_branch: "main" },
      }),
    );
    const row = hub?.service.status([...(hub?.hosts.keys() ?? [])][0] as string)[0];
    expect(row?.task_id).toBe(s.task_id);
    const db = new DatabaseSync(join(remote, "hub.db"), { readOnly: true });
    const base = (
      db.prepare("SELECT base_commit FROM tasks WHERE id = ?").get(s.task_id) as {
        base_commit: string;
      }
    ).base_commit;
    db.close();
    expect(base).toBe(head);
  }, 30_000);

  it("no allowed clone with the remote, or two of them: a refusal that names it", async () => {
    const other = join(dir.path, "other");
    mkdirSync(other);
    initRepo(other);
    await startHub([other]);
    const c = await senior();
    const r = await c.callTool({ name: "architect_mode", arguments: { mode: "on" } });
    expect(text(r)).toContain("нет разрешённого репозитория с remote");
    await hub?.close();
    const second = join(dir.path, "bb2");
    git(dir.path, "clone", "-q", bare, second);
    await startHub([buildbox, second]);
    const c2 = await senior();
    const r2 = await c2.callTool({ name: "architect_mode", arguments: { mode: "on" } });
    expect(text(r2)).toContain("нескольких разрешённых репозиториев");
    expect(text(r2)).toContain(second);
  }, 30_000);

  it("ssh refuses (password, host key): an error within 15 s, the hook passes", async () => {
    await startHub([buildbox]);
    const started = Date.now();
    const c = await senior({ FAKE_SSH_FAIL: "1" });
    const r = await c.callTool({ name: "architect_mode", arguments: { mode: "on" } });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(text(r)).toContain("хаб build-box недоступен");
    expect(text(r)).toContain("настройте вход по ключу");
    const hook = await runHook(local);
    expect(hook.stdout).toBe("");
    expect(hook.ms).toBeLessThan(1000);
  }, 30_000);

  it("pi-hub-shim missing on the build-box: the shim and init --remote say remote_command", async () => {
    await startHub([buildbox]);
    writeShimJson("/nonexistent/pi-hub-shim");
    const c = await senior();
    const r = await c.callTool({ name: "architect_mode", arguments: { mode: "on" } });
    expect(text(r)).toContain("pi-hub-shim не найден на build-box: укажите remote_command");
    const checks = await remoteChecks(
      { remote: "ssh://build-box", remote_command: "/nonexistent/pi-hub-shim" },
      sshEnv(),
    );
    expect(checks[0]).toMatchObject({ level: "fail" });
    expect(checks[0]?.detail).toContain("укажите remote_command");
  }, 30_000);

  it("doctor of a remote hub: ssh, protocol, response time and the build-box's doctor", async () => {
    await startHub([buildbox]);
    const checks = await remoteChecks(
      { remote: "ssh://build-box", remote_command: `'${process.execPath}' '${SHIM}'` },
      sshEnv(),
    );
    expect(checks[0]).toMatchObject({ name: "удалённый хаб", level: "ok" });
    expect(checks[0]?.detail).toMatch(/протокол 1\.\d+\.\d+, ответ \d+ мс/);
    expect(checks.some((c) => c.name === "build-box: конфиг")).toBe(true);
  }, 60_000);
});

describe("explainSsh", () => {
  const t = { remote: "ssh://bb", remote_command: "/home/u/.local/bin/pi-hub-shim" };
  const run = (stderr: string, code: number | null) => ({ code, stdout: "", stderr, ms: 1 });
  it("node missing behind the shim (a real ssh with nvm): full paths of node and shim", () => {
    const m = explainSsh(t, run("env: node: No such file or directory", 127));
    expect(m).toContain("не нашёл node");
    expect(m).toContain("--remote-command");
  });
  it("the shim itself missing", () => {
    expect(explainSsh(t, run("zsh:1: no such file or directory: x", 127))).toContain(
      "не найден на bb",
    );
  });
});
