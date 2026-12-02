import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { formatHookReply, parseHookInput } from "../src/hook.js";
import { LocalHookSocket } from "../src/local-socket.js";
import { hookSocketPath, projectKey } from "../src/paths.js";

describe("hook input and reply per client (ADR-0015, PD-C08)", () => {
  it("reads snake_case (Claude Code, Codex, ZCode) and camelCase (Antigravity)", () => {
    expect(parseHookInput('{"cwd":"/p","stop_hook_active":true,"session_id":"x"}')).toEqual({
      cwd: "/p",
      stopHookActive: true,
    });
    expect(parseHookInput('{"cwd":"/p","conversationId":"c","workspacePaths":["/p"]}')).toEqual({
      cwd: "/p",
    });
    expect(parseHookInput('{"stopHookActive":false}')).toEqual({ stopHookActive: false });
    expect(parseHookInput("not json")).toEqual({});
    expect(parseHookInput("")).toEqual({});
    expect(parseHookInput("[1]")).toEqual({});
  });

  it("Antigravity continues on `continue`, the others on `block`", () => {
    expect(JSON.parse(formatHookReply("antigravity", "r"))).toEqual({
      decision: "continue",
      reason: "r",
    });
    for (const c of ["claude-code", "codex", "zcode", "mcp"] as const) {
      expect(JSON.parse(formatHookReply(c, "r"))).toEqual({ decision: "block", reason: "r" });
    }
  });
});

describe("project key of the hook socket (ADR-0015 decision 5)", () => {
  const root = mkdtempSync(join(tmpdir(), "shim-key-"));
  const repo = join(root, "repo");
  const other = join(root, "other");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(other, ".git"), { recursive: true });
  symlinkSync(repo, join(root, "link"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("same for the whole repository and through a symlink; differs between projects", () => {
    const key = projectKey(repo);
    expect(key).toMatch(/^[0-9a-f]{8}$/);
    expect(projectKey(join(repo, "src"))).toBe(key);
    expect(projectKey(join(root, "link"))).toBe(key);
    expect(projectKey(other)).not.toBe(key);
  });

  it("null outside git or for a missing folder; the socket name then has no key", () => {
    expect(projectKey(root)).toBe(null);
    expect(projectKey(join(root, "missing"))).toBe(null);
    expect(hookSocketPath(42, null)).toMatch(/\/run\/42\.sock$/);
    expect(hookSocketPath(42, "abcd1234")).toMatch(/\/run\/42-abcd1234\.sock$/);
  });
});

function query(path: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const s = net.connect(path, () => s.write('{"type":"hook_query"}\n'));
    let buf = "";
    s.setEncoding("utf8");
    s.on("data", (c: string) => {
      buf += c;
    });
    s.on("end", () => resolve(JSON.parse(buf) as Record<string, unknown>));
    s.on("error", reject);
  });
}

const until = async (cond: () => Promise<boolean>, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return cond();
};

describe("two live shims under one socket name (app with several sessions of a project)", () => {
  const dir = mkdtempSync(join(tmpdir(), "shim-share-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("the owner sends hooks to the hub while both live; the survivor takes the name over", async () => {
    const path = join(dir, "1-abcd1234.sock");
    const log = join(dir, "hooks.log");
    const owner = new LocalHookSocket(path, log, () => undefined);
    const state = { block: true, reason: "question", question_ids: ["q1"] };
    owner.setState(state);
    expect(await owner.listen()).toBe(true);
    expect(await query(path)).toMatchObject({ block: true, reason: "question" });

    const second = new LocalHookSocket(path, log, () => undefined);
    expect(await second.listen()).toBe(true);
    owner.setState(state);
    expect(await query(path)).toMatchObject({ block: false, ask_hub: true });

    second.setState(state);
    owner.close();
    // the second shim takes the name over and answers for its own session
    expect(
      await until(async () => {
        try {
          return (await query(path)).block === true;
        } catch {
          return false;
        }
      }),
    ).toBe(true);
    second.close();
  });
});
