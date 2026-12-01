import type net from "node:net";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

/**
 * MCP transport over a socket that may be replaced (stage 4 FR-311, plan PD-408).
 *
 * The session's `McpServer` stays connected to this one transport for its whole life. A dropped
 * shim socket only detaches it: outgoing lines (answers that became ready during the gap)
 * are buffered up to `maxBuffer` bytes and flushed into the next socket. A line that is not
 * JSON-RPC (no `jsonrpc` field) goes to `onControl` — the shim's control messages
 * (`hook_shown`, stage 4 FR-309).
 */
export class SwappableTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  onControl?: (message: Record<string, unknown>) => void;

  private socket: net.Socket | null = null;
  private pending: { line: string; id?: string | number }[] = [];
  /** Request ids received and not yet answered into a live socket (stage 4 plan PD-411). */
  private readonly seen = new Set<string | number>();
  private pendingBytes = 0;
  private closed = false;
  private detachCurrent: (() => void) | null = null;

  constructor(private readonly maxBuffer = 1024 * 1024) {}

  async start(): Promise<void> {}

  get attached(): boolean {
    return this.socket !== null;
  }

  /** Reads lines from `socket` (with `rest`: bytes that came after the hello line). */
  attach(socket: net.Socket, rest: Buffer = Buffer.alloc(0)): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    this.detach();
    this.socket = socket;
    let buf = rest;
    const onData = (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      let nl = buf.indexOf(0x0a);
      while (nl >= 0) {
        const line = buf.subarray(0, nl).toString("utf8").replace(/\r$/, "");
        buf = buf.subarray(nl + 1);
        if (line.trim()) this.receive(line);
        nl = buf.indexOf(0x0a);
      }
    };
    const onEnd = () => {
      if (this.socket === socket) this.detach();
    };
    socket.on("data", onData);
    socket.on("close", onEnd);
    socket.on("error", onEnd);
    this.detachCurrent = () => {
      socket.off("data", onData);
      socket.off("close", onEnd);
      socket.off("error", onEnd);
    };
    for (const p of this.pending) {
      socket.write(p.line);
      if (p.id !== undefined) this.seen.delete(p.id);
    }
    this.pending = [];
    this.pendingBytes = 0;
    if (buf.length) onData(Buffer.alloc(0));
    socket.resume();
  }

  /** Forgets the socket (it closed or a newer one replaces it); the server stays. */
  detach(): void {
    this.detachCurrent?.();
    this.detachCurrent = null;
    const s = this.socket;
    this.socket = null;
    if (s && !s.destroyed) s.destroy();
  }

  /** Ids for `hello_ack.seen_ids`: received, answer not yet delivered. */
  seenIds(): (string | number)[] {
    return [...this.seen].slice(-1000);
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const id =
      "id" in message && !("method" in message) ? (message.id as string | number) : undefined;
    this.writeLine(`${JSON.stringify(message)}\n`, id);
  }

  /** A control line for the shim, outside JSON-RPC. */
  sendControl(message: Record<string, unknown>): void {
    this.writeLine(`${JSON.stringify(message)}\n`);
  }

  private writeLine(line: string, answers?: string | number): void {
    if (this.closed) return;
    if (this.socket && !this.socket.destroyed) {
      this.socket.write(line);
      if (answers !== undefined) this.seen.delete(answers);
      return;
    }
    const bytes = Buffer.byteLength(line);
    if (this.pendingBytes + bytes > this.maxBuffer) {
      // A shim that stays away this long gets no stale answers; the hub keeps the session.
      this.pending = [];
      this.pendingBytes = 0;
      this.seen.clear();
      return;
    }
    this.pending.push(answers !== undefined ? { line, id: answers } : { line });
    this.pendingBytes += bytes;
  }

  private receive(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      this.onerror?.(new Error(`invalid JSON from shim: ${(e as Error).message}`));
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if ("jsonrpc" in msg) {
      const m = msg as { id?: unknown; method?: unknown };
      if (typeof m.method === "string" && (typeof m.id === "string" || typeof m.id === "number"))
        this.seen.add(m.id);
      this.onmessage?.(msg as JSONRPCMessage);
    } else this.onControl?.(msg as Record<string, unknown>);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.detach();
    this.pending = [];
    this.onclose?.();
  }
}
