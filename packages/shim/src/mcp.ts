/**
 * MCP mode of pi-hub-shim (ADR-0002, spec FR-002): one tiny process per senior session.
 * stdio MCP <-> hub. Sends a Hello line, then copies lines both ways; after a dropped
 * connection it reconnects with the session token (stage 4 FR-311, see session.ts).
 * The hub is the local unix socket (started as `pi-hub serve` if needed), or, with
 * `~/.pi-hub/shim.json`, a hub on another machine through `ssh host pi-hub-shim --relay`
 * (stage 4 FR-308, remote.ts). If the hub stays unreachable it serves a stub MCP server with
 * `architect_mode` that explains the problem, so the senior's session is never blocked.
 * No business logic and no keys here.
 */
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  type ClientKind,
  HOOK_STATE_METHOD,
  isClientKind,
  LOCAL_HEAD_META,
  PROTOCOL_VERSION,
} from "@pi-hub/protocol";
import { connectWithAutostart } from "./hub-socket.js";
import { type HookState, LocalHookSocket } from "./local-socket.js";
import { hookSocketPath, hubHome, projectDir, projectKey, socketPath } from "./paths.js";
import {
  projectGit,
  readShimConfig,
  remoteError,
  type ShimRemote,
  spawnRelay,
  sshTarget,
} from "./remote.js";
import { type Ack, type Connect, ShimSession } from "./session.js";

const ACK_TIMEOUT_MS = 3_000;
/** ssh ConnectTimeout is 10 s: the senior gets an answer within 15 s (FR-308). */
const REMOTE_ACK_TIMEOUT_MS = 14_000;

type Handshake =
  | { ok: true; ack: Ack; rest: Buffer }
  | { ok: false; message: string; rejected?: boolean };

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Sends Hello and reads one line. Resolves the ack (plus bytes that followed it) or a reject reason. */
function handshake(
  socket: Duplex,
  hello: Record<string, unknown>,
  timeoutMs: number,
): Promise<Handshake> {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      resolve({ ok: false, message: "pi-hub did not answer the handshake" });
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return;
      cleanup();
      socket.pause();
      try {
        const msg = JSON.parse(buf.subarray(0, nl).toString("utf8")) as {
          type?: string;
          message?: string;
          token?: string;
          hub_instance?: string;
          seen_ids?: (string | number)[];
        };
        if (msg.type === "hello_ack")
          resolve({
            ok: true,
            ack: {
              token: msg.token ?? "",
              hub_instance: msg.hub_instance ?? "",
              seen_ids: Array.isArray(msg.seen_ids) ? msg.seen_ids : [],
            },
            rest: buf.subarray(nl + 1),
          });
        else
          resolve({
            ok: false,
            rejected: true,
            message: msg.message ?? "pi-hub rejected the connection",
          });
      } catch {
        resolve({ ok: false, message: "pi-hub sent an invalid handshake" });
      }
    };
    const onClose = () => {
      cleanup();
      resolve({ ok: false, message: "pi-hub closed the connection" });
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", onClose);
    };
    socket.on("data", onData);
    socket.on("close", onClose);
    socket.on("error", () => undefined);
    socket.write(
      `${JSON.stringify({ type: "hello", protocol_version: PROTOCOL_VERSION, ...hello })}\n`,
    );
  });
}

function baseHello(client: ClientKind, cwd: string, token: string | undefined) {
  return {
    client,
    parent_pid: process.ppid,
    pid: process.pid,
    cwd,
    ...(token ? { token } : {}),
  };
}

function connectLocal(client: ClientKind, cwd: string): Connect {
  const path = socketPath();
  return async (token) => {
    const s = await connectWithAutostart(path);
    if (!s) return { ok: false, message: "хаб не запущен и не стартовал за 3 с" };
    const r = await handshake(s, baseHello(client, cwd, token), ACK_TIMEOUT_MS);
    if (!r.ok) s.destroy();
    return r.ok ? { ok: true, socket: s, ack: r.ack, rest: r.rest } : r;
  };
}

function connectRemote(cfg: ShimRemote, client: ClientKind, cwd: string): Connect {
  return async (token) => {
    const pipe = spawnRelay(cfg);
    const hello = { ...baseHello(client, cwd, token), relay: true, ...projectGit(cwd) };
    const r = await handshake(pipe.stream, hello, REMOTE_ACK_TIMEOUT_MS);
    if (r.ok) return { ok: true, socket: pipe.stream, ack: r.ack, rest: r.rest };
    if (!pipe.stream.destroyed) {
      // give ssh a moment to exit and say why
      await new Promise((res) => {
        const t = setTimeout(res, 500);
        pipe.stream.once("close", () => {
          clearTimeout(t);
          res(undefined);
        });
      });
    }
    pipe.stream.destroy();
    if (r.rejected) return { ok: false, message: r.message };
    const why = pipe.why();
    return { ok: false, message: remoteError(cfg, r.message, why.stderr, why.code) };
  };
}

/** A remote shim adds the laptop's branch and commit to every `start` (plan PD-404). */
function withLocalHead(cwd: string): (line: string) => string {
  return (line) => {
    if (!line.includes('"start"')) return line;
    try {
      const msg = JSON.parse(line) as {
        method?: string;
        params?: { name?: string; _meta?: Record<string, unknown> };
      };
      if (msg.method !== "tools/call" || msg.params?.name !== "start") return line;
      const head = projectGit(cwd).local_head;
      if (!head) return line;
      msg.params._meta = { ...msg.params._meta, [LOCAL_HEAD_META]: head };
      return `${JSON.stringify(msg)}\n`;
    } catch {
      return line;
    }
  };
}

/** Stub server: keeps the senior's session healthy and tells it what is wrong. */
async function serveStub(text: string): Promise<void> {
  const server = new McpServer({ name: "pi-hub", version: "0.1.0" });
  server.registerTool(
    "architect_mode",
    { description: "Turn pi-hub delegation on/off for this session (only when the user asks)." },
    async () => ({ isError: true, content: [{ type: "text", text }] }),
  );
  await server.connect(new StdioServerTransport());
  // main() paused stdin while connecting; a 'data' listener does not undo an explicit pause.
  process.stdin.resume();
}

/**
 * The client's first bytes (its `initialize`). The shim registers a session in the hub only after
 * them: ZCode starts MCP servers and abandons them without a word (ADR-0015 decision 9).
 * Null when stdin closes first.
 */
function firstInput(): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const onData = (chunk: Buffer) => {
      process.stdin.off("end", onEnd);
      process.stdin.pause();
      resolve(chunk);
    };
    const onEnd = () => {
      process.stdin.off("data", onData);
      resolve(null);
    };
    process.stdin.once("data", onData);
    process.stdin.once("end", onEnd);
  });
}

async function main(): Promise<void> {
  // A client this shim does not know yet still gets a working session, as a plain MCP client.
  const named = argValue("--client");
  const client: ClientKind = isClientKind(named) ? named : "mcp";
  const cwd = projectDir(process.env.PI_HUB_PROJECT_DIR, process.cwd());
  const first = await firstInput();
  if (!first) return;
  const remote = readShimConfig();
  const connect = remote ? connectRemote(remote, client, cwd) : connectLocal(client, cwd);
  const conn = await connect(undefined);
  if (!conn.ok) {
    process.stdin.unshift(first);
    return serveStub(
      remote ? conn.message : `pi-hub недоступен: ${conn.message}. Запустите \`pi-hub doctor\`.`,
    );
  }
  // The Stop hook of this session asks here (stage 4 FR-309): the agent is our parent.
  const hookSocket = new LocalHookSocket(
    hookSocketPath(process.ppid, projectKey(cwd)),
    join(hubHome(), "logs", "hooks.log"),
    (ids) => session.sendControl({ type: "hook_shown", question_ids: ids }),
  );
  await hookSocket.listen();
  const session: ShimSession = new ShimSession(connect, (line) => process.stdout.write(line), {
    ...(remote
      ? {
          rewrite: withLocalHead(cwd),
          awayMessage: `хаб ${sshTarget(remote.remote).host} недоступен: shim переподключается через ssh, повторите вызов позже`,
        }
      : {}),
    onHubControl: (msg) => {
      if (msg.method === HOOK_STATE_METHOD && isHookState(msg.params))
        hookSocket.setState(msg.params);
    },
    onExit: () => {
      hookSocket.close();
      process.exit(0);
    },
  });
  session.start(conn.socket, conn.ack, conn.rest);
  const decoder = new StringDecoder("utf8");
  session.fromClient(decoder.write(first));
  process.stdin.on("data", (chunk: Buffer) => session.fromClient(decoder.write(chunk)));
  process.stdin.on("end", () => session.end());
  process.stdin.resume();
}

function isHookState(v: unknown): v is HookState {
  const s = v as HookState | null;
  return (
    !!s &&
    typeof s.block === "boolean" &&
    Array.isArray(s.question_ids) &&
    (s.reason === undefined || typeof s.reason === "string")
  );
}

void main();
