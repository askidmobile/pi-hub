import type net from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { HOOK_STATE_METHOD, HookShownSchema, type HookState } from "@pi-hub/protocol";
import { SwappableTransport } from "../transport/swappable-transport.js";

/**
 * A senior session that outlives one shim connection (stage 4 FR-311, FR-303; plan PD-403).
 *
 * Holds the session's `McpServer` on a `SwappableTransport`. When the socket closes, the host
 * waits `graceMs` for the shim to come back with the session token; a reconnect inside the
 * grace period only swaps the socket — requests in flight are answered on the new one. When
 * the grace period runs out, `onGone` marks the session's tasks ownerless. A late reconnect
 * (after `onGone`) calls `onBack`.
 */
export class SessionHost {
  readonly transport = new SwappableTransport();
  private graceTimer: NodeJS.Timeout | undefined;
  private gone = false;
  private closed = false;

  constructor(
    readonly sessionId: string,
    readonly server: McpServer,
    private readonly opts: {
      graceMs: number;
      onGone: (sessionId: string) => void;
      onBack: (sessionId: string) => void;
      /** Stage 4 FR-309: the hook state of this session, and the shim's `hook_shown`. */
      hookState?: (sessionId: string) => HookState;
      onHookShown?: (sessionId: string, questionIds: string[]) => void;
    },
  ) {
    this.transport.onControl = (msg) => {
      const shown = HookShownSchema.safeParse(msg);
      if (!shown.success) return;
      this.opts.onHookShown?.(this.sessionId, shown.data.question_ids);
      this.pushHookState(true);
    };
  }

  private lastHookState = "";

  /**
   * Sends the hook state to the shim when it changed (or always with `force`, e.g. after a
   * reconnect). A notification inside the MCP stream; the shim keeps it, never forwards it.
   */
  pushHookState(force = false): void {
    if (!this.opts.hookState || this.closed) return;
    const state = this.opts.hookState(this.sessionId);
    const key = JSON.stringify(state);
    if (!force && key === this.lastHookState) return;
    this.lastHookState = key;
    const msg = { jsonrpc: "2.0", method: HOOK_STATE_METHOD, params: state };
    void this.transport.send(msg as unknown as JSONRPCMessage);
  }

  async start(): Promise<void> {
    await this.server.connect(this.transport);
  }

  /** True while a shim socket is attached or the grace period is running. */
  get connected(): boolean {
    return !this.closed && !this.gone;
  }

  get attached(): boolean {
    return this.transport.attached;
  }

  attach(socket: net.Socket): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    clearTimeout(this.graceTimer);
    this.graceTimer = undefined;
    if (this.gone) {
      this.gone = false;
      this.opts.onBack(this.sessionId);
    }
    this.transport.attach(socket);
    this.pushHookState(true);
    socket.once("close", () => {
      if (this.transport.attached || this.closed) return; // a newer socket replaced this one
      this.startGrace();
    });
  }

  /** Starts the grace period without a socket (hub restart: the shim may still come back). */
  startGrace(): void {
    if (this.closed || this.gone || this.graceTimer) return;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = undefined;
      if (this.transport.attached || this.closed) return;
      this.gone = true;
      this.opts.onGone(this.sessionId);
    }, this.opts.graceMs);
    this.graceTimer.unref();
  }

  /** Drops the socket but keeps the session (tests; a shim must reconnect). */
  dropSocket(): void {
    this.transport.detach();
    this.startGrace();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.graceTimer);
    await this.server.close();
  }
}
