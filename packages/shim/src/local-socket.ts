import { appendFileSync, chmodSync, mkdirSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import { dirname } from "node:path";

/**
 * The shim's socket for the Stop hook of its own session (stage 4 FR-309, plan PD-401, PD-409):
 * `<hub home>/run/<agent pid>[-<project key>].sock`, mode 0600 (see paths.ts hookSocketPath). The hub sends the session's hook state
 * (`notifications/pi-hub/hook_state`); the hook asks here and gets the answer from memory in a
 * few milliseconds, local or remote hub alike. The decision is the hub's; the shim only
 * remembers it, applies the one per-call rule (no block while the client already continues
 * because of a Stop hook) and reports what it showed back to the hub.
 */
/** A shim joining the owner of its socket name, and the owner reply. */
const SHARE = "hook_share";
const SHARED = "hook_shared";

export interface HookState {
  block: boolean;
  reason?: string;
  question_ids: string[];
}

export class LocalHookSocket {
  private state: HookState = { block: false, question_ids: [] };
  private server: net.Server | null = null;
  private ino: number | undefined;
  /** Links of live shims that share this socket's name (we own it). */
  private readonly sharers = new Set<net.Socket>();
  /** Our link to the shim that owns the name (it owns, we share). */
  private link: net.Socket | null = null;
  private closed = false;

  constructor(
    private readonly path: string,
    private readonly logFile: string,
    private readonly onShown: (questionIds: string[]) => void,
  ) {}

  setState(s: HookState): void {
    this.state = s;
  }

  /**
   * Listens; a failure (path too long, no rights) only means the hook takes the hub path.
   * If a live shim already owns the name (an app runs several sessions of one project under
   * one agent process), this shim joins it instead: while both live, the owner answers every
   * hook with `ask_hub`, and the hub picks the session (ADR-0015 decision 5). When the owner
   * exits, this shim takes the name over.
   */
  async listen(): Promise<boolean> {
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      mkdirSync(dirname(this.logFile), { recursive: true });
      if (await this.join()) return true;
      // A socket left by a crashed shim, or one of a shim older than the sharing protocol.
      rmSync(this.path, { force: true });
      const server = net.createServer((s) => this.serve(s));
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.path, () => {
          server.off("error", reject);
          resolve();
        });
      });
      chmodSync(this.path, 0o600);
      this.ino = statSync(this.path).ino;
      server.unref();
      this.server = server;
      return true;
    } catch (e) {
      this.log({ decision: "pass", why: `сокет хука не открыт: ${(e as Error).message}` });
      return false;
    }
  }

  /** Removes the socket file only if it is still ours (a newer shim may have replaced it). */
  close(): void {
    this.closed = true;
    this.link?.destroy();
    this.link = null;
    for (const s of this.sharers) s.destroy();
    this.sharers.clear();
    this.server?.close();
    this.server = null;
    try {
      if (this.ino !== undefined && statSync(this.path).ino === this.ino) rmSync(this.path);
    } catch {
      // already gone
    }
  }

  /** Joins a live owner of the name; false if there is none (or it is an older shim). */
  private join(ms = 200): Promise<boolean> {
    return new Promise((resolve) => {
      const s = net.connect(this.path);
      let buf = "";
      let joined = false;
      const fail = () => {
        clearTimeout(timer);
        s.destroy();
        resolve(false);
      };
      const timer = setTimeout(fail, ms);
      s.setEncoding("utf8");
      s.once("connect", () => s.write(`${JSON.stringify({ type: SHARE })}\n`));
      s.on("data", (c: string) => {
        if (joined) return;
        buf += c;
        if (!buf.includes("\n")) return;
        if (!buf.includes(`"${SHARED}"`)) return fail();
        joined = true;
        clearTimeout(timer);
        s.unref();
        this.link = s;
        this.log({ decision: "pass", why: "сокет хука общий с другой сессией: хук спросит хаб" });
        resolve(true);
      });
      s.on("error", () => (joined ? undefined : fail()));
      s.once("close", () => {
        if (!joined) return fail();
        this.link = null;
        // the owner is gone: take the name over (or join the next owner)
        if (!this.closed) setTimeout(() => void this.listen(), 20).unref();
      });
    });
  }

  private serve(socket: net.Socket): void {
    let buf = "";
    let sharer = false;
    socket.setEncoding("utf8");
    socket.on("error", () => undefined);
    socket.on("close", () => this.sharers.delete(socket));
    socket.on("data", (c: string) => {
      if (sharer) return;
      buf += c;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      let q: { type?: unknown; stop_hook_active?: unknown } = {};
      try {
        q = JSON.parse(buf.slice(0, nl)) as typeof q;
      } catch {
        // an unreadable query is answered with «pass»
      }
      if (q.type === SHARE) {
        sharer = true;
        this.sharers.add(socket);
        socket.write(`${JSON.stringify({ type: SHARED })}\n`);
        return;
      }
      socket.end(`${JSON.stringify(this.answer(q.stop_hook_active === true))}\n`);
    });
  }

  private answer(stopHookActive: boolean): {
    type: "hook_reply";
    block: boolean;
    reason?: string;
    ask_hub?: true;
  } {
    if (this.sharers.size > 0) {
      this.log({ decision: "pass", why: "сокет общий: хук спросит хаб" });
      return { type: "hook_reply", block: false, ask_hub: true };
    }
    const s = this.state;
    if (!s.block || !s.reason) {
      this.log({ decision: "pass", why: "нет новых вопросов" });
      return { type: "hook_reply", block: false };
    }
    if (stopHookActive) {
      this.log({ decision: "pass", why: "stop_hook_active" });
      return { type: "hook_reply", block: false };
    }
    // Once: until the hub sends a new state, this one is spent.
    this.state = { block: false, question_ids: [] };
    this.onShown(s.question_ids);
    this.log({ decision: "block", questions: s.question_ids });
    return { type: "hook_reply", block: true, reason: s.reason };
  }

  private log(record: Record<string, unknown>): void {
    try {
      appendFileSync(
        this.logFile,
        `${JSON.stringify({ time: new Date().toISOString(), source: "shim", via: "local", pid: process.pid, ...record })}\n`,
      );
    } catch {
      // logging must never break the hook
    }
  }
}
