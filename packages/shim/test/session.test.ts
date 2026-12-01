import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ShimSession } from "../src/session.js";

/** Stage 4 FR-311: the shim side of reconnecting, without a hub. */
function socketPair(): Promise<{ server: net.Server; client: net.Socket; peer: net.Socket }> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.once("connection", (peer) => resolve({ server, client, peer }));
      const client = net.connect(port, "127.0.0.1");
    });
  });
}

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return cond();
};

describe("ShimSession", () => {
  const servers: net.Server[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
  });

  it("a request queued while the hub is away gets an error after failAfterMs", async () => {
    const { server, client, peer } = await socketPair();
    servers.push(server);
    const out: string[] = [];
    const session = new ShimSession(
      async () => ({ ok: false, message: "down" }),
      (l) => out.push(l),
      { failAfterMs: 100 },
    );
    session.start(client, { token: "t", hub_instance: "a" }, Buffer.alloc(0));
    peer.destroy();
    await until(() => client.destroyed);
    session.fromClient(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
    session.fromClient(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/x" })}\n`);
    expect(await until(() => out.length === 1, 3000)).toBe(true);
    expect(JSON.parse(out[0] as string)).toMatchObject({
      id: 7,
      error: { message: expect.stringContaining("недоступен") },
    });
    session.end();
  });

  it("requests in flight get an error when the hub restarted; queued lines go to the new hub", async () => {
    const first = await socketPair();
    const second = await socketPair();
    servers.push(first.server, second.server);
    const out: string[] = [];
    const tokens: (string | undefined)[] = [];
    const session = new ShimSession(
      async (token) => {
        tokens.push(token);
        return {
          ok: true,
          socket: second.client,
          ack: { token: "t2", hub_instance: "b" },
          rest: Buffer.alloc(0),
        };
      },
      (l) => out.push(l),
    );
    session.start(first.client, { token: "t1", hub_instance: "a" }, Buffer.alloc(0));
    const got: string[] = [];
    second.peer.on("data", (d) => got.push(d.toString()));
    session.fromClient(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" })}\n`);
    await new Promise((r) => setTimeout(r, 30));
    first.peer.destroy();
    await until(() => first.client.destroyed);
    session.fromClient(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    expect(await until(() => out.length === 1 && got.join("").includes('"id":2'))).toBe(true);
    expect(tokens).toEqual(["t1"]);
    expect(JSON.parse(out[0] as string)).toMatchObject({
      id: 1,
      error: { message: expect.stringContaining("перезапустился") },
    });
    session.end();
  });

  it("same hub instance: no errors, answers keep flowing; hub control lines never reach the client", async () => {
    const first = await socketPair();
    const second = await socketPair();
    servers.push(first.server, second.server);
    const out: string[] = [];
    const control: unknown[] = [];
    const session = new ShimSession(
      async () => ({
        ok: true,
        socket: second.client,
        ack: { token: "t1", hub_instance: "a" },
        rest: Buffer.alloc(0),
      }),
      (l) => out.push(l),
      { onHubControl: (m) => control.push(m) },
    );
    session.start(first.client, { token: "t1", hub_instance: "a" }, Buffer.alloc(0));
    session.fromClient(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" })}\n`);
    await new Promise((r) => setTimeout(r, 30));
    first.peer.destroy();
    await new Promise((r) => setTimeout(r, 100)); // the reconnect is immediate
    second.peer.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/pi-hub/hook_state", params: { block: false } })}\n`,
    );
    second.peer.write(`${JSON.stringify({ type: "hook_note" })}\n`);
    second.peer.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } })}\n`);
    expect(await until(() => out.length === 1)).toBe(true);
    expect(JSON.parse(out[0] as string)).toMatchObject({ id: 1, result: { ok: true } });
    expect(control).toHaveLength(2);
    session.end();
  });

  it("same hub: a request the old socket swallowed is sent again, one the hub saw is not", async () => {
    const first = await socketPair();
    const second = await socketPair();
    servers.push(first.server, second.server);
    const session = new ShimSession(
      async () => ({
        ok: true,
        socket: second.client,
        ack: { token: "t1", hub_instance: "a", seen_ids: [1] },
        rest: Buffer.alloc(0),
      }),
      () => undefined,
    );
    session.start(first.client, { token: "t1", hub_instance: "a" }, Buffer.alloc(0));
    const got: string[] = [];
    second.peer.on("data", (d) => got.push(d.toString()));
    session.fromClient(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" })}\n`);
    session.fromClient(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call" })}\n`);
    await new Promise((r) => setTimeout(r, 30));
    first.peer.destroy();
    expect(await until(() => got.join("").includes('"id":2'))).toBe(true);
    expect(got.join("")).not.toContain('"id":1');
    session.end();
  });
});
