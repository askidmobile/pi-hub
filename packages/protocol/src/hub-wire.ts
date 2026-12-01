import { z } from "zod";
import type { ClientKind } from "./status.js";

/** First message from shim (or hook) to hub. */
export interface Hello {
  type: "hello";
  protocol_version: string;
  client: ClientKind;
  client_session_id?: string; // from client hooks (e.g. Claude Code session_id)
  parent_pid: number; // fallback key shared by shim and hooks of one session
  pid: number; // the shim process itself, for logs and doctor
  /** Working directory of the senior agent; the hub resolves the git root and remote itself. */
  cwd: string;
  /** Reconnect token from a previous `hello_ack` (stage 4 FR-311). */
  token?: string;
  /** Came through `ssh host pi-hub-shim --relay` from another machine (FR-308). */
  relay?: boolean;
  /** `origin` of the project on the senior's machine; the hub matches its clone by it (FR-308). */
  origin?: string;
  /** Current branch and commit on the senior's machine (FR-312). */
  local_head?: LocalHead;
}

export interface LocalHead {
  branch: string;
  commit: string;
}

export interface HelloAck {
  type: "hello_ack";
  protocol_version: string;
  senior_session_id: string;
  mode: "on" | "off";
  /** Token for the next reconnect of this session (FR-311). */
  token: string;
  /** true: the same session came back (its tasks and questions are kept). */
  resumed: boolean;
  /**
   * Random id of this hub process. A shim that reconnects to another instance (the hub
   * restarted) knows its requests in flight will never be answered (stage 4 plan PD-403).
   */
  hub_instance: string;
  /**
   * Same hub instance only: ids of this session's requests the hub has received and not yet
   * delivered an answer for (being processed, or answered while the shim was away). A shim
   * resends its unanswered requests that are not here: they died in the old socket.
   */
  seen_ids?: (string | number)[];
}

export interface HelloReject {
  type: "hello_reject";
  reason:
    | "incompatible_protocol"
    | "unauthorized"
    | "project_not_allowed"
    | "bad_hello"
    | "no_project_for_origin"
    | "ambiguous_origin";
  message: string;
}

/**
 * One-shot request of a client hook (`pi-hub-shim hook stop`), sent instead of `Hello` as the
 * first line; the hub answers one `HookReply` line and closes the connection (stage 2 FR-108).
 * The hub maps `pid` to a senior session through the process ancestry (plan PD-107, PD-110).
 */
export const HookQuerySchema = z.object({
  type: z.literal("hook_query"),
  protocol_version: z.string(),
  event: z.literal("stop"),
  client: z.enum(["claude-code", "codex", "mcp"]),
  pid: z.number().int(),
  cwd: z.string(),
  stop_hook_active: z.boolean().optional(),
});
export type HookQuery = z.infer<typeof HookQuerySchema>;

/** `reason` is shown to the senior when `block` is true. */
export const HookReplySchema = z.object({
  type: z.literal("hook_reply"),
  block: z.boolean(),
  reason: z.string().max(1024).optional(),
});
export type HookReply = z.infer<typeof HookReplySchema>;

/** Runtime validation of the first line a shim sends. */
export const HelloSchema = z.object({
  type: z.literal("hello"),
  protocol_version: z.string(),
  client: z.enum(["claude-code", "codex", "mcp"]),
  client_session_id: z.string().optional(),
  parent_pid: z.number().int(),
  pid: z.number().int(),
  cwd: z.string(),
  token: z.string().max(256).optional(),
  relay: z.boolean().optional(),
  origin: z.string().max(2048).optional(),
  local_head: z
    .object({ branch: z.string().max(512), commit: z.string().regex(/^[0-9a-f]{7,64}$/) })
    .optional(),
});

/** `local_head` of a remote shim, refreshed in `_meta` of every `start` call (plan PD-404). */
export const LOCAL_HEAD_META = "pi-hub/local_head";
export const LocalHeadSchema = z.object({
  branch: z.string().max(512),
  commit: z.string().regex(/^[0-9a-f]{7,64}$/),
});

/**
 * Hub -> shim, inside the MCP stream: what the Stop hook of this session should answer right
 * now (stage 4 FR-309, plan PD-401). The shim keeps the latest one and never forwards it to the
 * client. The decision is the hub's; the shim only remembers it.
 */
export const HOOK_STATE_METHOD = "notifications/pi-hub/hook_state";
export const HookStateSchema = z.object({
  block: z.boolean(),
  reason: z.string().max(1024).optional(),
  question_ids: z.array(z.string()).max(50),
});
export type HookState = z.infer<typeof HookStateSchema>;

/**
 * Shim -> hub, a line outside JSON-RPC: the hook showed these questions, do not block on them
 * again (FR-309, stage 2 FR-108 «once»).
 */
export const HookShownSchema = z.object({
  type: z.literal("hook_shown"),
  question_ids: z.array(z.string()).max(50),
});
export type HookShown = z.infer<typeof HookShownSchema>;
