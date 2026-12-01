import { appendFileSync, chmodSync, mkdirSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import { dirname } from "node:path";

/**
 * The shim's socket for the Stop hook of its own session (stage 4 FR-309, plan PD-401, PD-409):
 * `<hub home>/run/<agent pid>.sock`, mode 0600. The hub sends the session's hook state
 * (`notifications/pi-hub/hook_state`); the hook asks here and gets the answer from memory in a
 * few milliseconds, local or remote hub alike. The decision is the hub's; the shim only
 * remembers it, applies the one per-call rule (no block while the client already continues
 * because of a Stop hook) and reports what it showed back to the hub.
 */
export interface HookState {
  block: boolean;
  reason?: string;
  question_ids: string[];
}

export class LocalHookSocket {
  private state: HookState = { block: false, question_ids: [] };
  private server: net.Server | null = null;
  private ino: number | undefined;

  constructor(
    private readonly path: string,
    private readonly logFile: string,
    private readonly onShown: (questionIds: string[]) => void,
  ) {}

  setState(s: HookState): void {
    this.state = s;
  }

  /** Listens; a failure (path too long, no rights) only means the hook takes the hub path. */
  async listen(): Promise<boolean> {
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      mkdirSync(dirname(this.logFile), { recursive: true });
      // A socket left by a crashed shim of the same agent PID, or an older shim we replace.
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
    this.server?.close();
    this.server = null;
    try {
      if (this.ino !== undefined && statSync(this.path).ino === this.ino) rmSync(this.path);
    } catch {
      // already gone
    }
  }

  private serve(socket: net.Socket): void {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("error", () => undefined);
    socket.on("data", (c: string) => {
      buf += c;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      let q: { stop_hook_active?: unknown } = {};
      try {
        q = JSON.parse(buf.slice(0, nl)) as typeof q;
      } catch {
        // an unreadable query is answered with «pass»
      }
      socket.end(`${JSON.stringify(this.answer(q.stop_hook_active === true))}\n`);
    });
  }

  private answer(stopHookActive: boolean): { type: "hook_reply"; block: boolean; reason?: string } {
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
