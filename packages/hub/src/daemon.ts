import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import type net from "node:net";
import { join } from "node:path";
import type { Logger } from "pino";
import { Accounting } from "./accounting/accounting.js";
import { defaultExtensionPath } from "./assets.js";
import { loadHub, loadSecrets, watchAllowedRepos } from "./config/load.js";
import type { HubPaths } from "./config/paths.js";
import { PriceBook } from "./config/prices.js";
import type { HubConfig } from "./config/schema.js";
import { createSessionServer } from "./facade/mcp-facade.js";
import { createLogger } from "./log.js";
import { HookResolver } from "./sessions/hook-resolver.js";
import { HookService } from "./sessions/hook-service.js";
import { SessionHost } from "./sessions/session-host.js";
import { SessionRegistry, SessionRejected } from "./sessions/session-registry.js";
import { migrate, openDatabase } from "./storage/db.js";
import { Repos } from "./storage/repos.js";
import { pidAlive, TaskService } from "./tasks/task-service.js";
import { listenUnix } from "./transport/unix-server.js";
import { GitLock } from "./workspaces/git.js";
import { WorkspaceManager } from "./workspaces/workspace-manager.js";

/**
 * Hub daemon (spec FR-001, FR-022): lock -> logger -> config/secrets -> DB + migrations ->
 * recovery -> socket. One process; Pi workers are children. Only this process writes the DB.
 */
export class AlreadyRunningError extends Error {
  constructor(public readonly pid: number) {
    super(`pi-hub is already running (pid ${pid})`);
    this.name = "AlreadyRunningError";
  }
}

export interface DaemonHandle {
  paths: HubPaths;
  config: HubConfig;
  service: TaskService;
  logger: Logger;
  /** Live sessions by id (stage 4 FR-311): a host outlives one shim connection. */
  hosts: ReadonlyMap<string, SessionHost>;
  close(): Promise<void>;
}

/**
 * Exclusive lock file holding our PID; a stale lock of a dead process is taken over.
 * The PID is written to a temp file first and hard-linked into place, so the lock never
 * exists without its PID: a concurrent starter cannot mistake a half-written lock for a
 * stale one and delete it.
 */
export function acquireLock(file: string): () => void {
  const tmp = `${file}.${process.pid}`;
  const fd = openSync(tmp, "w", 0o600);
  writeSync(fd, String(process.pid));
  closeSync(fd);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        linkSync(tmp, file);
        return () => {
          try {
            if (readFileSync(file, "utf8").trim() === String(process.pid)) unlinkSync(file);
          } catch {
            /* already removed */
          }
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const content = readLock(file);
        const pid = Number.parseInt(content ?? "", 10);
        if (Number.isFinite(pid) && pid !== process.pid && pidAlive(pid))
          throw new AlreadyRunningError(pid);
        // Take over only the lock we judged stale, not one a racing starter just replaced.
        if (readLock(file) === content) rmSync(file, { force: true });
      }
    }
    throw new Error(`could not acquire ${file}`);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function readLock(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return undefined;
  }
}

export async function startDaemon(env: NodeJS.ProcessEnv = process.env): Promise<DaemonHandle> {
  const { paths, config } = loadHub(env);
  watchAllowedRepos(config, paths.config);
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  const releaseLock = acquireLock(paths.lock);
  let server: net.Server | undefined;
  try {
    const secrets = loadSecrets(paths.env);
    const logger = createLogger({ file: paths.hubLog, secrets: Object.values(secrets.values) });
    for (const w of secrets.warnings) logger.warn(w);
    logger.info({ home: paths.home, socket: paths.socket }, "pi-hub starting");

    const db = openDatabase(paths.db);
    const applied = migrate(db);
    if (applied.length) logger.info({ applied }, "migrations applied");
    const repos = new Repos(db);
    const service = new TaskService({
      repos,
      config,
      paths,
      secrets: secrets.values,
      wm: new WorkspaceManager(paths.worktreesDir, new GitLock()),
      accounting: new Accounting(
        repos,
        new PriceBook(paths.prices, (e) =>
          logger.warn({ err: e.message }, "prices.yaml ignored: manual prices unavailable"),
        ),
      ),
      logger,
      pi: {
        bin: config.pi.bin,
        binArgs: config.pi.bin_args,
        extensionPath: config.pi.extension_path ?? defaultExtensionPath(),
        extraExtensions: config.pi.extensions,
      },
    });
    const sessions = new SessionRegistry(repos, config);
    service.recover();
    service.startSweeps();
    const hubInstance = randomBytes(8).toString("hex");
    const graceMs = config.limits.disconnect_grace_seconds * 1000;
    const hosts = new Map<string, SessionHost>();
    const gone = (id: string) => {
      repos.markDisconnected(id, new Date().toISOString());
      logger.info({ senior_session_id: id }, "senior session gone: shim did not come back");
    };
    // After a restart, shims of sessions that were connected may still come back (FR-311).
    const startupGrace = new Map<string, NodeJS.Timeout>();
    for (const s of repos.sessionsNotDisconnected()) {
      const t = setTimeout(() => {
        startupGrace.delete(s.id);
        if (!hosts.has(s.id)) gone(s.id);
      }, graceMs);
      t.unref();
      startupGrace.set(s.id, t);
    }
    const hooks = new HookService(
      repos,
      new HookResolver(repos, (id) => hosts.get(id)?.attached ?? false),
      join(paths.logsDir, "hooks.log"),
    );

    // Any task change (a question asked or answered, a task adopted) may change some session's
    // hook state; recomputing it for the few live sessions is cheap (FR-309).
    const refreshHooks = () => {
      for (const h of hosts.values()) if (h.attached) h.pushHookState();
    };
    service.on("changed", () => refreshHooks());

    server = await listenUnix(
      paths.socket,
      async (hello) => {
        let connected: Awaited<ReturnType<SessionRegistry["connect"]>>;
        try {
          connected = await sessions.connect(hello);
        } catch (e) {
          if (!(e instanceof SessionRejected)) throw e;
          logger.warn({ client: hello.client, reason: e.reason }, "remote session refused");
          return { ok: false, reason: e.reason, message: e.message };
        }
        const { session, token, resumed } = connected;
        logger.info(
          {
            senior_session_id: session.id,
            client: hello.client,
            parent_pid: hello.parent_pid,
            shim_pid: hello.pid,
            resumed,
            relay: hello.relay === true,
          },
          resumed ? "senior session reconnected" : "senior session connected",
        );
        return {
          ok: true,
          ack: {
            senior_session_id: session.id,
            mode: session.mode,
            token,
            resumed,
            hub_instance: hubInstance,
            seen_ids: hosts.get(session.id)?.transport.seenIds() ?? [],
          },
          onReady: (socket: net.Socket) => {
            clearTimeout(startupGrace.get(session.id));
            startupGrace.delete(session.id);
            if (session.disconnected_at) repos.markDisconnected(session.id, null);
            let host = hosts.get(session.id);
            if (!host) {
              host = new SessionHost(
                session.id,
                createSessionServer(
                  { service, sessions, config, logger, onSessionChanged: refreshHooks },
                  session.id,
                  hello.client,
                ),
                {
                  graceMs,
                  onGone: gone,
                  onBack: (id) => {
                    repos.markDisconnected(id, null);
                    logger.info({ senior_session_id: id }, "senior session back after grace");
                  },
                  hookState: (id) => hooks.stateFor(id),
                  onHookShown: (id, ids) => hooks.markShown(id, ids),
                },
              );
              hosts.set(session.id, host);
              void host.start();
            }
            host.attach(socket);
            socket.on("close", () => {
              logger.info({ senior_session_id: session.id }, "senior session socket closed");
            });
          },
        };
      },
      logger,
      async (query) => {
        const d = await hooks.decide(query);
        refreshHooks(); // the fallback path marked questions shown
        return d;
      },
    );
    logger.info("pi-hub listening");

    let closing: Promise<void> | undefined;
    const close = () => {
      closing ??= (async () => {
        logger.info("pi-hub stopping");
        await service.shutdown();
        for (const t of startupGrace.values()) clearTimeout(t);
        // Closing the hosts destroys the shim sockets, so server.close() does not wait for
        // live clients (TD-202); the sessions stay in the database for their shims to resume.
        await Promise.all([...hosts.values()].map((h) => h.close()));
        await new Promise<void>((r) => server?.close(() => r()) ?? r());
        if (existsSync(paths.socket)) unlinkSync(paths.socket);
        db.close();
        releaseLock();
        logger.info("pi-hub stopped");
      })();
      return closing;
    };
    return { paths, config, service, logger, hosts, close };
  } catch (e) {
    server?.close();
    releaseLock();
    throw e;
  }
}
