import type { Duplex } from "node:stream";

/**
 * The shim side of a session that survives a dropped socket (stage 4 FR-311, plan PD-403).
 *
 * Still a pipe of JSON-RPC lines, with three memories and no decisions:
 * - the session token from `hello_ack`, to come back as the same session;
 * - ids of client requests the hub has not answered yet: if the hub restarted (another
 *   `hub_instance`), nobody will answer them, so the shim answers each with an error;
 * - client lines written while the hub is away (up to 1 MB): they go out after the reconnect,
 *   and a request waiting longer than `failAfterMs` gets an error instead.
 * Lines from the hub that are not for the client go to `onHubControl` (stage 4 FR-309).
 */
export interface Ack {
  token: string;
  hub_instance: string;
  seen_ids?: (string | number)[];
}

export type Connect = (
  token: string | undefined,
) => Promise<{ ok: true; socket: Duplex; ack: Ack; rest: Buffer } | { ok: false; message: string }>;

interface Queued {
  line: string;
  id?: string | number;
  at: number;
}

const RECONNECT_DELAYS_MS = [500, 1000, 2000, 5000];
const MAX_QUEUE_BYTES = 1024 * 1024;

export class ShimSession {
  private socket: Duplex | null = null;
  private token: string | undefined;
  private hubInstance: string | undefined;
  /** Unanswered requests with their lines: resent if the old socket swallowed them. */
  private readonly inflight = new Map<string | number, string>();
  private queue: Queued[] = [];
  private queueBytes = 0;
  private clientBuf = "";
  private hubBuf = "";
  private reconnecting = false;
  private ended = false;
  private sweep: NodeJS.Timeout | undefined;

  constructor(
    private readonly connect: Connect,
    private readonly toClient: (line: string) => void,
    private readonly opts: {
      failAfterMs?: number;
      /** The error for a request that waited too long while the hub was away. */
      awayMessage?: string;
      /** Client line -> hub line (a remote shim adds the laptop's commit to `start`). */
      rewrite?: (line: string) => string;
      onHubControl?: (msg: Record<string, unknown>) => void;
      onExit?: () => void;
    } = {},
  ) {}

  /** Takes over a socket that already passed the handshake. */
  start(socket: Duplex, ack: Ack, rest: Buffer): void {
    this.token = ack.token;
    this.hubInstance = ack.hub_instance;
    this.attach(socket, rest);
  }

  /** Bytes from the client (stdin). */
  fromClient(chunk: string): void {
    this.clientBuf += chunk;
    let nl = this.clientBuf.indexOf("\n");
    while (nl >= 0) {
      const line = this.clientBuf.slice(0, nl + 1);
      this.clientBuf = this.clientBuf.slice(nl + 1);
      if (line.trim()) this.sendLine(line);
      nl = this.clientBuf.indexOf("\n");
    }
  }

  /** A control line for the hub, outside JSON-RPC (`hook_shown`); dropped while away. */
  sendControl(msg: Record<string, unknown>): void {
    if (this.socket && !this.socket.destroyed) this.socket.write(`${JSON.stringify(msg)}\n`);
  }

  /** The client closed stdin: the session is over. */
  end(): void {
    this.ended = true;
    clearInterval(this.sweep);
    if (this.socket) this.socket.end();
    else this.opts.onExit?.();
  }

  private sendLine(raw: string): void {
    const line = this.opts.rewrite ? this.opts.rewrite(raw) : raw;
    const id = requestId(line);
    if (this.socket && !this.socket.destroyed) {
      if (id !== undefined) this.inflight.set(id, line);
      this.socket.write(line);
      return;
    }
    const bytes = Buffer.byteLength(line);
    if (this.queueBytes + bytes > MAX_QUEUE_BYTES) {
      if (id !== undefined) this.fail(id, "очередь shim переполнена, пока хаб недоступен");
      return;
    }
    this.queue.push({ line, at: Date.now(), ...(id !== undefined ? { id } : {}) });
    this.queueBytes += bytes;
  }

  private attach(socket: Duplex, rest: Buffer): void {
    this.socket = socket;
    this.hubBuf = "";
    const onData = (chunk: Buffer) => {
      this.hubBuf += chunk.toString("utf8");
      let nl = this.hubBuf.indexOf("\n");
      while (nl >= 0) {
        const line = this.hubBuf.slice(0, nl + 1);
        this.hubBuf = this.hubBuf.slice(nl + 1);
        this.fromHub(line);
        nl = this.hubBuf.indexOf("\n");
      }
    };
    socket.on("data", onData);
    const onGone = () => {
      if (this.socket !== socket) return;
      socket.off("data", onData);
      this.socket = null;
      if (this.ended) return this.opts.onExit?.();
      void this.reconnect();
    };
    socket.once("close", onGone);
    socket.on("error", () => undefined); // 'close' follows
    if (rest.length) onData(rest);
    for (const q of this.queue) {
      if (q.id !== undefined) this.inflight.set(q.id, q.line);
      socket.write(q.line);
    }
    this.queue = [];
    this.queueBytes = 0;
    socket.resume();
  }

  private fromHub(line: string): void {
    if (!line.trim()) return;
    let msg: Record<string, unknown> | undefined;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // not ours to judge: pass it through
    }
    if (msg && typeof msg === "object") {
      const forHub =
        !("jsonrpc" in msg) ||
        (typeof msg.method === "string" && msg.method.startsWith("notifications/pi-hub/"));
      if (forHub) {
        this.opts.onHubControl?.(msg);
        return; // never forwarded to the client
      }
      if ("id" in msg && !("method" in msg)) this.inflight.delete(msg.id as string | number);
    }
    this.toClient(line);
  }

  private async reconnect(): Promise<void> {
    if (this.reconnecting) return;
    this.reconnecting = true;
    this.sweep = setInterval(() => this.failStale(), 1000);
    this.sweep.unref();
    for (let attempt = 0; !this.ended; attempt++) {
      const r = await this.connect(this.token);
      if (r.ok) {
        const lost: string[] = [];
        if (r.ack.hub_instance !== this.hubInstance) {
          for (const id of this.inflight.keys())
            this.fail(id, "хаб перезапустился, ответа не будет: повторите вызов");
          this.inflight.clear();
        } else {
          // The same hub: requests it never saw died in the old socket — send them again.
          const seen = new Set(r.ack.seen_ids ?? []);
          for (const [id, line] of this.inflight) if (!seen.has(id)) lost.push(line);
        }
        for (const line of lost.reverse()) this.queue.unshift({ line, at: Date.now() });
        this.token = r.ack.token;
        this.hubInstance = r.ack.hub_instance;
        clearInterval(this.sweep);
        this.reconnecting = false;
        this.attach(r.socket, r.rest);
        return;
      }
      this.failStale();
      const delay = RECONNECT_DELAYS_MS[
        Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)
      ] as number;
      await new Promise((res) => setTimeout(res, delay));
    }
    clearInterval(this.sweep);
    this.reconnecting = false;
  }

  /** Requests queued longer than `failAfterMs` get an error: the senior must not hang. */
  private failStale(): void {
    const limit = Date.now() - (this.opts.failAfterMs ?? 15_000);
    const keep: Queued[] = [];
    for (const q of this.queue) {
      if (q.id !== undefined && q.at < limit) {
        this.fail(
          q.id,
          this.opts.awayMessage ??
            "pi-hub недоступен: shim переподключается, повторите вызов позже",
        );
        this.queueBytes -= Buffer.byteLength(q.line);
      } else keep.push(q);
    }
    this.queue = keep;
  }

  private fail(id: string | number, message: string): void {
    this.toClient(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } })}\n`);
  }
}

/** The id of a JSON-RPC request line (it has `method` and `id`), else undefined. */
function requestId(line: string): string | number | undefined {
  try {
    const msg = JSON.parse(line) as { id?: unknown; method?: unknown };
    if (
      typeof msg.method === "string" &&
      (typeof msg.id === "string" || typeof msg.id === "number")
    )
      return msg.id;
  } catch {
    // not JSON-RPC: forwarded as is
  }
  return undefined;
}
