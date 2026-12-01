import { createHash, randomBytes } from "node:crypto";
import type { ClientKind, DelegationMode } from "@pi-hub/protocol";
import { loadProjectConfig } from "../config/load.js";
import { CLIENT_DEFAULTS, type HubConfig } from "../config/schema.js";
import type { ProjectRow, Repos, SeniorSessionRow } from "../storage/repos.js";
import { gitTopLevel, remoteUrl } from "../workspaces/repo.js";
import { matchProjectByOrigin, redactRemote } from "./origin.js";

/** A `hello` the hub refuses with a reason the shim shows as is (stage 4 FR-308). */
export class SessionRejected extends Error {
  constructor(
    public readonly reason: "no_project_for_origin" | "ambiguous_origin",
    message: string,
  ) {
    super(message);
    this.name = "SessionRejected";
  }
}

/** sha256 of a session token: only the hash is stored (stage 4 FR-311). */
export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Senior sessions (spec FR-004, FR-006). A new shim connection creates a session and a token;
 * a shim that comes back with the token gets the same session (stage 4 FR-311, D-311). The
 * agent's PID never restores a session: the OS may hand it to another process. Mode
 * precedence, narrowest wins: project `.pi-hub.toml` > client default
 * (`delegation_on_connect`) > global default.
 */
export class SessionRegistry {
  constructor(
    private readonly repos: Repos,
    private readonly config: HubConfig,
  ) {}

  async connect(hello: {
    client: ClientKind;
    parent_pid: number;
    cwd: string;
    token?: string | undefined;
    /** Through `ssh host pi-hub-shim --relay`: `cwd` is a path on another machine (FR-308). */
    relay?: boolean | undefined;
    origin?: string | undefined;
  }): Promise<{
    session: SeniorSessionRow;
    project: ProjectRow | null;
    token: string;
    resumed: boolean;
  }> {
    if (hello.token) {
      const known = this.repos.sessionByTokenHash(tokenHash(hello.token));
      if (known && known.client === hello.client) {
        this.repos.touchSession(known.id);
        const project = known.project_id ? (this.repos.getProject(known.project_id) ?? null) : null;
        return { session: known, project, token: hello.token, resumed: true };
      }
      // Unknown token (another hub's database, a deleted session): a fresh session.
    }
    const root = hello.relay ? await this.cloneFor(hello.origin) : await gitTopLevel(hello.cwd);
    const remote = root ? await remoteUrl(root) : null;
    // No password from an https remote in the database (stage 4 plan PD-410).
    const project = root ? this.repos.upsertProject(root, remote && redactRemote(remote)) : null;
    const mode = this.initialMode(hello.client, root);
    const session = this.repos.createSession({
      client: hello.client,
      parent_pid: hello.parent_pid,
      project_id: project?.id ?? null,
      mode,
    });
    if (hello.relay) this.repos.setSessionRelay(session.id, true);
    const token = randomBytes(24).toString("base64url");
    this.repos.setSessionToken(session.id, tokenHash(token));
    return { session, project, token, resumed: false };
  }

  /** The allowed clone with the same remote as the senior's project (FR-308). */
  private async cloneFor(origin: string | undefined): Promise<string> {
    if (!origin) {
      throw new SessionRejected(
        "no_project_for_origin",
        "у проекта на машине старшего нет remote origin: удалённому хабу нужен общий remote",
      );
    }
    const match = await matchProjectByOrigin(origin, this.config.allowed_repos);
    if (!match.ok) throw new SessionRejected(match.reason, match.message);
    return match.repoRoot;
  }

  initialMode(client: ClientKind, repoRoot: string | null): DelegationMode {
    if (repoRoot) {
      const project = loadProjectConfig(repoRoot);
      if (project.delegation) return project.delegation;
    }
    const clientRule = { ...CLIENT_DEFAULTS[client], ...this.config.clients[client] };
    if (clientRule.delegation_on_connect) return "on";
    return this.config.delegation_default;
  }

  get(sessionId: string): SeniorSessionRow | undefined {
    return this.repos.getSession(sessionId);
  }

  setMode(sessionId: string, mode: DelegationMode): void {
    this.repos.setSessionMode(sessionId, mode);
  }

  touch(sessionId: string): void {
    this.repos.touchSession(sessionId);
  }
}
