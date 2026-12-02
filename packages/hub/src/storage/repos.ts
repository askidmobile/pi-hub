import { createHash, randomUUID } from "node:crypto";
import type {
  ClientKind,
  DelegationMode,
  QualityStatus,
  QuestionKind,
  RoutedBy,
  TaskStatus,
} from "@pi-hub/protocol";
import type { Db } from "./db.js";

const now = () => new Date().toISOString();

export interface ProjectRow {
  id: string;
  repo_root: string;
  remote_url: string | null;
  default_mode: DelegationMode;
  daily_budget: number | null;
}

export interface SeniorSessionRow {
  id: string;
  client: ClientKind;
  client_session_id: string | null;
  parent_pid: number | null;
  project_id: string | null;
  mode: DelegationMode;
  connected_at: string;
  last_seen_at: string;
  token_id: string | null;
  /** sha256 of the reconnect token (stage 4 FR-311); the token itself lives in the shim. */
  token_hash: string | null;
  /** Set once the shim has not come back within the grace period (FR-303). */
  disconnected_at: string | null;
  /** 1: connected through ssh from another machine (FR-308). */
  relay: number;
}

export interface TaskRow {
  id: string;
  owner_session_id: string;
  project_id: string;
  status: TaskStatus;
  role: string | null;
  model: string | null;
  routed_by: RoutedBy | null;
  route_reason: string | null;
  escalated_from_task_id: string | null;
  worktree_path: string | null;
  branch: string | null;
  pi_session_path: string | null;
  log_path: string | null;
  summary: string | null;
  quality_status: QualityStatus | null;
  pid: number | null;
  created_at: string;
  finished_at: string | null;
  task_text: string;
  base_branch: string | null;
  warnings_json: string;
  assumptions_json: string;
  failure_reason: string | null;
  cost_usd: number;
  attempt: number;
  started_at: string | null;
  base_commit: string | null;
  quality_issues_json: string;
  quality_log_path: string | null;
  /** 1 / 0 / NULL: the first model passed its first check (stage 3 FR-205, D-215). */
  first_try_pass: number | null;
  /** Stage 4: the last ownership transfer (FR-304). */
  adopted_from_session_id: string | null;
  adopted_at: string | null;
  /** Status to return to when an orphaned task is adopted (FR-306). */
  status_before_orphan: "needs_input" | "interrupted" | null;
  /** Why a queued task waits: «лимит проекта 2/2» (FR-307). */
  queue_reason: string | null;
  /** `origin <branch>` the branch was pushed to by a remote hub (FR-310). */
  pushed_remote: string | null;
  /** 1: a finished task's worktree holds uncommitted changes (worktree sweep, ADR-0016). */
  worktree_dirty: number;
}

/**
 * Columns a caller may change after insert. `id`, `project_id`, `created_at` are fixed;
 * the owner changes only through `setOwner` (atomic, stage 4 FR-304).
 */
export type TaskPatch = Partial<
  Omit<
    TaskRow,
    | "id"
    | "owner_session_id"
    | "project_id"
    | "created_at"
    | "adopted_from_session_id"
    | "adopted_at"
  >
>;

/** A task on the project board (stage 4 FR-301) with its owner session's state. */
export type BoardTaskRow = TaskRow & {
  owner_client: ClientKind;
  owner_disconnected_at: string | null;
};

export interface NewTask {
  owner_session_id: string;
  project_id: string;
  task_text: string;
  base_branch: string;
  role: string | null;
  model: string | null;
  routed_by: RoutedBy;
  route_reason: string;
}

export interface StepInput {
  task_id: string;
  model: string;
  provider: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost: number;
  cost_source: CostSource;
  /** Price used for `tokens_x_price`, USD per 1M tokens (stage 2 FR-116). */
  price_json?: string | null;
  latency_ms?: number | null;
  tool_name?: string | null;
  /** `router` for a System One request (stage 3 FR-222); `worker` by default. */
  kind?: "worker" | "router";
}

/** One model's turn on a task (stage 3 FR-205). */
export interface ModelRunRow {
  task_id: string;
  seq: number;
  model: string;
  routed_by: RoutedBy;
  reason: string | null;
  started_at: string;
  finished_at: string | null;
  quality: QualityStatus | null;
}

/**
 * What a usage report covers (stage 3 FR-206): tasks of one session, of one project or all;
 * steps from `since` on, tasks created from `since` on (`null` = everything).
 */
export interface UsageFilter {
  sessionId?: string;
  projectId?: string;
  since: string | null;
}

/** Step totals of one model or role. `key` is `provider/model` or the role (NULL → ""). */
export interface UsageCostRow {
  key: string;
  steps: number;
  unknown_steps: number;
  cost: number;
  input: number;
  output: number;
  cache_read: number;
}

/** Task counts of one model or role for the PASS shares (D-215: SKIPPED is left out). */
export interface UsageTaskRow {
  key: string;
  tasks: number;
  /** Tasks whose first run was checked (PASS or FAIL): the share's denominator. */
  first_try_checked: number;
  first_try_pass: number;
  /** Tasks with the final PASS (for a model: it was the last model of the task). */
  pass_tasks: number;
  pass_cost: number;
}

/** Where a step's cost comes from, most accurate first (stage 2 FR-116). */
export type CostSource = "provider" | "pi_event" | "tokens_x_price" | "unknown";

export interface QuestionRow {
  id: string;
  task_id: string;
  round: number;
  kind: QuestionKind;
  text: string;
  options_json: string | null;
  critical: number;
  answer: string | null;
  answered_by: string | null;
  asked_at: string;
  /** Set when answered or closed without an answer (`cancel`); NULL means open. */
  answered_at: string | null;
  pi_dialog_id: string | null;
  resume_status: "planning" | "running" | null;
  hook_delivered_at: string | null;
}

export interface NewQuestion {
  task_id: string;
  kind: QuestionKind;
  text: string;
  options?: string[] | undefined;
  pi_dialog_id?: string | null;
  resume_status: "planning" | "running";
}

export interface BaselineRow {
  project_id: string;
  base_commit: string;
  command: string;
  exit_code: number | null;
  timed_out: number;
  checked_at: string;
}

export interface UsageTotals {
  steps: number;
  /** Steps with `cost_source = unknown`: their cost is not in `cost` (FR-117). */
  unknown_steps: number;
  cost: number;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

const TASK_PATCHABLE = new Set<keyof TaskPatch>([
  "status",
  "role",
  "model",
  "routed_by",
  "route_reason",
  "escalated_from_task_id",
  "worktree_path",
  "branch",
  "pi_session_path",
  "log_path",
  "summary",
  "quality_status",
  "pid",
  "finished_at",
  "task_text",
  "base_branch",
  "warnings_json",
  "assumptions_json",
  "failure_reason",
  "cost_usd",
  "attempt",
  "started_at",
  "base_commit",
  "quality_issues_json",
  "quality_log_path",
  "first_try_pass",
  "status_before_orphan",
  "queue_reason",
  "pushed_remote",
  "worktree_dirty",
]);

/** Deterministic project id: the same repository always maps to the same row. */
export function projectIdFor(repoRoot: string): string {
  return `p_${createHash("sha256").update(repoRoot).digest("hex").slice(0, 12)}`;
}

export function parseJsonList(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** All SQL lives here; the rest of the hub never writes queries. */
export class Repos {
  constructor(private readonly db: Db) {}

  // --- projects ---

  upsertProject(repoRoot: string, remoteUrl: string | null): ProjectRow {
    const id = projectIdFor(repoRoot);
    this.db
      .prepare(
        `INSERT INTO projects (id, repo_root, remote_url) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET remote_url = COALESCE(excluded.remote_url, remote_url)`,
      )
      .run(id, repoRoot, remoteUrl);
    return this.getProject(id) as ProjectRow;
  }

  getProject(id: string): ProjectRow | undefined {
    return this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow | undefined;
  }

  // --- senior sessions ---

  createSession(input: {
    client: ClientKind;
    parent_pid: number;
    project_id: string | null;
    mode: DelegationMode;
    client_session_id?: string | null;
  }): SeniorSessionRow {
    const id = `s_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO senior_sessions
           (id, client, client_session_id, parent_pid, project_id, mode, connected_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.client,
        input.client_session_id ?? null,
        input.parent_pid,
        input.project_id,
        input.mode,
        ts,
        ts,
      );
    return this.getSession(id) as SeniorSessionRow;
  }

  getSession(id: string): SeniorSessionRow | undefined {
    return this.db.prepare("SELECT * FROM senior_sessions WHERE id = ?").get(id) as
      | SeniorSessionRow
      | undefined;
  }

  setSessionMode(id: string, mode: DelegationMode): void {
    this.db
      .prepare("UPDATE senior_sessions SET mode = ?, last_seen_at = ? WHERE id = ?")
      .run(mode, now(), id);
  }

  /** Sessions whose shim was started by one of `pids` (hook resolution, plan PD-107). */
  sessionsByParentPids(pids: readonly number[], client?: ClientKind): SeniorSessionRow[] {
    if (pids.length === 0) return [];
    const marks = pids.map(() => "?").join(", ");
    const byClient = client ? " AND client = ?" : "";
    return this.db
      .prepare(
        `SELECT * FROM senior_sessions WHERE parent_pid IN (${marks})${byClient}
         ORDER BY last_seen_at DESC`,
      )
      .all(...pids, ...(client ? [client] : [])) as unknown as SeniorSessionRow[];
  }

  sessionsForProject(projectId: string, client?: ClientKind): SeniorSessionRow[] {
    const byClient = client ? " AND client = ?" : "";
    return this.db
      .prepare(
        `SELECT * FROM senior_sessions WHERE project_id = ?${byClient} ORDER BY last_seen_at DESC`,
      )
      .all(projectId, ...(client ? [client] : [])) as unknown as SeniorSessionRow[];
  }

  /** Stage 4 FR-311: the session a reconnecting shim proves with its token. */
  setSessionToken(id: string, tokenHash: string): void {
    this.db.prepare("UPDATE senior_sessions SET token_hash = ? WHERE id = ?").run(tokenHash, id);
  }

  sessionByTokenHash(tokenHash: string): SeniorSessionRow | undefined {
    return this.db.prepare("SELECT * FROM senior_sessions WHERE token_hash = ?").get(tokenHash) as
      | SeniorSessionRow
      | undefined;
  }

  /** `at` = when the grace period ran out (FR-303); `null` = the shim is back. */
  markDisconnected(id: string, at: string | null): void {
    this.db
      .prepare("UPDATE senior_sessions SET disconnected_at = ?, last_seen_at = ? WHERE id = ?")
      .run(at, now(), id);
  }

  /** Sessions not marked disconnected: after a hub restart their shims may still come back. */
  sessionsNotDisconnected(): SeniorSessionRow[] {
    return this.db
      .prepare("SELECT * FROM senior_sessions WHERE disconnected_at IS NULL")
      .all() as unknown as SeniorSessionRow[];
  }

  setSessionRelay(id: string, relay: boolean): void {
    this.db.prepare("UPDATE senior_sessions SET relay = ? WHERE id = ?").run(relay ? 1 : 0, id);
  }

  touchSession(id: string): void {
    this.db.prepare("UPDATE senior_sessions SET last_seen_at = ? WHERE id = ?").run(now(), id);
  }

  // --- tasks ---

  /** `t_0001`, `t_0002`, ... in creation order; width grows past 9999. */
  nextTaskId(): string {
    const row = this.db
      .prepare(
        "SELECT MAX(CAST(SUBSTR(id, 3) AS INTEGER)) AS n FROM tasks WHERE id LIKE 't\\_%' ESCAPE '\\'",
      )
      .get() as { n: number | null } | undefined;
    const next = (row?.n ?? 0) + 1;
    return `t_${String(next).padStart(4, "0")}`;
  }

  insertTask(input: NewTask): TaskRow {
    const id = this.nextTaskId();
    this.db
      .prepare(
        `INSERT INTO tasks
           (id, owner_session_id, project_id, status, role, model, routed_by, route_reason,
            task_text, base_branch, created_at)
         VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.owner_session_id,
        input.project_id,
        input.role,
        input.model,
        input.routed_by,
        input.route_reason,
        input.task_text,
        input.base_branch,
        now(),
      );
    return this.getTask(id) as TaskRow;
  }

  getTask(id: string): TaskRow | undefined {
    return this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
  }

  updateTask(id: string, patch: TaskPatch): void {
    const keys = Object.keys(patch) as (keyof TaskPatch)[];
    if (keys.length === 0) return;
    for (const k of keys) {
      if (!TASK_PATCHABLE.has(k)) throw new Error(`task column "${String(k)}" is not patchable`);
    }
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    const values = keys.map((k) => (patch[k] ?? null) as string | number | null);
    this.db.prepare(`UPDATE tasks SET ${sets} WHERE id = ?`).run(...values, id);
  }

  /**
   * Atomic ownership transfer (stage 4 FR-304): succeeds only if the task still belongs to
   * `fromSessionId`, so of two concurrent `adopt` calls exactly one wins.
   */
  setOwner(taskId: string, toSessionId: string, fromSessionId: string): boolean {
    const r = this.db
      .prepare(
        `UPDATE tasks SET owner_session_id = ?, adopted_from_session_id = ?, adopted_at = ?
         WHERE id = ? AND owner_session_id = ?`,
      )
      .run(toSessionId, fromSessionId, now(), taskId, fromSessionId);
    return Number(r.changes) === 1;
  }

  /**
   * Tasks of a project with their owner's client and disconnect time (FR-301), newest first.
   * `statuses` empty = every status.
   */
  boardForProject(projectId: string, statuses: readonly TaskStatus[] = []): BoardTaskRow[] {
    const marks = statuses.map(() => "?").join(", ");
    const byStatus = statuses.length ? ` AND t.status IN (${marks})` : "";
    return this.db
      .prepare(
        `SELECT t.*, s.client AS owner_client, s.disconnected_at AS owner_disconnected_at
         FROM tasks t JOIN senior_sessions s ON s.id = t.owner_session_id
         WHERE t.project_id = ?${byStatus}
         ORDER BY t.created_at DESC, t.id DESC`,
      )
      .all(projectId, ...statuses) as unknown as BoardTaskRow[];
  }

  /** True if this notification was already sent (FR-322); otherwise records it and returns false. */
  claimNotification(taskId: string, kind: "orphaned" | "question_waiting"): boolean {
    const r = this.db
      .prepare(
        "INSERT INTO notifications (task_id, kind, sent_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
      )
      .run(taskId, kind, now());
    return Number(r.changes) === 0;
  }

  listTasksByOwner(ownerSessionId: string): TaskRow[] {
    return this.db
      .prepare("SELECT * FROM tasks WHERE owner_session_id = ? ORDER BY created_at, id")
      .all(ownerSessionId) as unknown as TaskRow[];
  }

  listTasksByStatus(statuses: readonly TaskStatus[]): TaskRow[] {
    if (statuses.length === 0) return [];
    const marks = statuses.map(() => "?").join(", ");
    return this.db
      .prepare(`SELECT * FROM tasks WHERE status IN (${marks}) ORDER BY created_at, id`)
      .all(...statuses) as unknown as TaskRow[];
  }

  listAllTasks(limit = 200): TaskRow[] {
    return this.db
      .prepare("SELECT * FROM tasks ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(limit) as unknown as TaskRow[];
  }

  // --- questions ---

  /** Rounds count from 1 per task; the id is stable and readable (`q_t_0142_1`). */
  insertQuestion(q: NewQuestion): QuestionRow {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(round), 0) + 1 AS round FROM questions WHERE task_id = ?")
      .get(q.task_id) as { round: number };
    const id = `q_${q.task_id}_${row.round}`;
    this.db
      .prepare(
        `INSERT INTO questions
           (id, task_id, round, kind, text, options_json, pi_dialog_id, resume_status, asked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        q.task_id,
        row.round,
        q.kind,
        q.text,
        q.options?.length ? JSON.stringify(q.options) : null,
        q.pi_dialog_id ?? null,
        q.resume_status,
        now(),
      );
    return this.getQuestion(id) as QuestionRow;
  }

  getQuestion(id: string): QuestionRow | undefined {
    return this.db.prepare("SELECT * FROM questions WHERE id = ?").get(id) as
      | QuestionRow
      | undefined;
  }

  /** The task's open question; a worker asks one at a time, so at most one is open. */
  openQuestion(taskId: string): QuestionRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM questions WHERE task_id = ? AND answered_at IS NULL ORDER BY round DESC LIMIT 1",
      )
      .get(taskId) as QuestionRow | undefined;
  }

  answerQuestion(id: string, answer: string, answeredBy: string): void {
    this.db
      .prepare(
        "UPDATE questions SET answer = ?, answered_by = ?, answered_at = ? WHERE id = ? AND answered_at IS NULL",
      )
      .run(answer, answeredBy, now(), id);
  }

  /** Closes an open question without an answer (task cancelled). */
  closeQuestion(id: string): void {
    this.db
      .prepare("UPDATE questions SET answered_at = ? WHERE id = ? AND answered_at IS NULL")
      .run(now(), id);
  }

  /** Open questions of every task owned by the session, oldest first. */
  openQuestionsForSession(seniorSessionId: string): QuestionRow[] {
    return this.db
      .prepare(
        `SELECT q.* FROM questions q JOIN tasks t ON t.id = q.task_id
         WHERE t.owner_session_id = ? AND q.answered_at IS NULL
         ORDER BY q.asked_at, q.id`,
      )
      .all(seniorSessionId) as unknown as QuestionRow[];
  }

  markHookDelivered(id: string): void {
    this.db
      .prepare(
        "UPDATE questions SET hook_delivered_at = ? WHERE id = ? AND hook_delivered_at IS NULL",
      )
      .run(now(), id);
  }

  countQuestions(taskId: string): { asked: number; answered: number } {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS asked, COUNT(answer) AS answered FROM questions WHERE task_id = ?`,
      )
      .get(taskId) as { asked: number; answered: number };
  }

  // --- quality baselines ---

  getBaseline(projectId: string, baseCommit: string): BaselineRow[] {
    return this.db
      .prepare("SELECT * FROM quality_baselines WHERE project_id = ? AND base_commit = ?")
      .all(projectId, baseCommit) as unknown as BaselineRow[];
  }

  putBaseline(row: Omit<BaselineRow, "checked_at">): void {
    this.db
      .prepare(
        `INSERT INTO quality_baselines (project_id, base_commit, command, exit_code, timed_out, checked_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, base_commit, command) DO UPDATE SET
           exit_code = excluded.exit_code, timed_out = excluded.timed_out,
           checked_at = excluded.checked_at`,
      )
      .run(row.project_id, row.base_commit, row.command, row.exit_code, row.timed_out, now());
  }

  // --- steps ---

  insertStep(step: StepInput): void {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM steps WHERE task_id = ?")
      .get(step.task_id) as { seq: number };
    this.db
      .prepare(
        `INSERT INTO steps
           (task_id, seq, model, provider, input_tokens, output_tokens, cache_read_tokens,
            cache_write_tokens, cost, cost_source, price_json, latency_ms, tool_name, kind,
            created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        step.task_id,
        row.seq,
        step.model,
        step.provider,
        step.input_tokens,
        step.output_tokens,
        step.cache_read_tokens,
        step.cache_write_tokens,
        step.cost,
        step.cost_source,
        step.price_json ?? null,
        step.latency_ms ?? null,
        step.tool_name ?? null,
        step.kind ?? "worker",
        now(),
      );
  }

  taskUsage(taskId: string): UsageTotals {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS steps, COALESCE(SUM(cost_source = 'unknown'), 0) AS unknown_steps,
                COALESCE(SUM(cost), 0) AS cost,
                COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(output_tokens), 0) AS output,
                COALESCE(SUM(cache_read_tokens), 0) AS cache_read,
                COALESCE(SUM(cache_write_tokens), 0) AS cache_write
         FROM steps WHERE task_id = ?`,
      )
      .get(taskId) as unknown as UsageTotals;
  }

  /** Steps with an unknown price over every task of the session (FR-117). */
  sessionUnknownSteps(seniorSessionId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM steps s JOIN tasks t ON t.id = s.task_id
         WHERE t.owner_session_id = ? AND s.cost_source = 'unknown'`,
      )
      .get(seniorSessionId) as { n: number };
    return row.n;
  }

  sessionCost(seniorSessionId: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(s.cost), 0) AS cost
         FROM steps s JOIN tasks t ON t.id = s.task_id
         WHERE t.owner_session_id = ?`,
      )
      .get(seniorSessionId) as { cost: number };
    return row.cost;
  }

  // --- model runs (stage 3 FR-205) ---

  /** Opens the next run of the task; returns its `seq`. */
  startModelRun(
    taskId: string,
    run: { model: string; routed_by: RoutedBy; reason?: string | null },
  ): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM task_model_runs WHERE task_id = ?")
      .get(taskId) as { seq: number };
    this.db
      .prepare(
        `INSERT INTO task_model_runs (task_id, seq, model, routed_by, reason, started_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(taskId, row.seq, run.model, run.routed_by, run.reason ?? null, now());
    return row.seq;
  }

  finishModelRun(taskId: string, seq: number, quality: QualityStatus | null): void {
    this.db
      .prepare(
        "UPDATE task_model_runs SET finished_at = ?, quality = ? WHERE task_id = ? AND seq = ?",
      )
      .run(now(), quality, taskId, seq);
  }

  modelRuns(taskId: string): ModelRunRow[] {
    return this.db
      .prepare("SELECT * FROM task_model_runs WHERE task_id = ? ORDER BY seq")
      .all(taskId) as unknown as ModelRunRow[];
  }

  setFirstTryPass(taskId: string, pass: boolean | null): void {
    this.updateTask(taskId, { first_try_pass: pass === null ? null : pass ? 1 : 0 });
  }

  // --- usage report (stage 3 FR-206) ---

  /** Totals of the filter: steps of the period, tasks created in it, unchecked tasks. */
  usageTotals(f: UsageFilter): UsageTotals & { tasks: number; unchecked_tasks: number } {
    const steps = usageWhere(f, "s.created_at");
    const totals = this.db
      .prepare(
        `SELECT COUNT(*) AS steps, COALESCE(SUM(s.cost_source = 'unknown'), 0) AS unknown_steps,
                COALESCE(SUM(s.cost), 0) AS cost,
                COALESCE(SUM(s.input_tokens), 0) AS input,
                COALESCE(SUM(s.output_tokens), 0) AS output,
                COALESCE(SUM(s.cache_read_tokens), 0) AS cache_read,
                COALESCE(SUM(s.cache_write_tokens), 0) AS cache_write
         FROM steps s JOIN tasks t ON t.id = s.task_id WHERE ${steps.sql}`,
      )
      .get(...steps.args) as unknown as UsageTotals;
    const tasks = usageWhere(f, "t.created_at");
    const counts = this.db
      .prepare(
        `SELECT COUNT(*) AS tasks, COALESCE(SUM(t.quality_status = 'SKIPPED'), 0) AS unchecked_tasks
         FROM tasks t WHERE ${tasks.sql}`,
      )
      .get(...tasks.args) as { tasks: number; unchecked_tasks: number };
    return { ...totals, ...counts };
  }

  /** Step totals per model (`provider/model` of the step) or per role of the task. */
  usageCostBy(dim: "model" | "role", f: UsageFilter): UsageCostRow[] {
    const w = usageWhere(f, "s.created_at");
    const key = dim === "model" ? "s.provider || '/' || s.model" : "COALESCE(t.role, '')";
    return this.db
      .prepare(
        `SELECT ${key} AS key, COUNT(*) AS steps,
                COALESCE(SUM(s.cost_source = 'unknown'), 0) AS unknown_steps,
                COALESCE(SUM(s.cost), 0) AS cost,
                COALESCE(SUM(s.input_tokens), 0) AS input,
                COALESCE(SUM(s.output_tokens), 0) AS output,
                COALESCE(SUM(s.cache_read_tokens), 0) AS cache_read
         FROM steps s JOIN tasks t ON t.id = s.task_id WHERE ${w.sql}
         GROUP BY key ORDER BY cost DESC, steps DESC`,
      )
      .all(...w.args) as unknown as UsageCostRow[];
  }

  /**
   * Task counts per model (every model that ran on the task; first-try share by the first
   * run, final PASS by the last run) or per role, for tasks created in the period.
   */
  usageTasksBy(dim: "model" | "role", f: UsageFilter): UsageTaskRow[] {
    const w = usageWhere(f, "t.created_at");
    const sql =
      dim === "role"
        ? `SELECT COALESCE(t.role, '') AS key, COUNT(*) AS tasks,
                  COALESCE(SUM(t.first_try_pass IS NOT NULL), 0) AS first_try_checked,
                  COALESCE(SUM(t.first_try_pass = 1), 0) AS first_try_pass,
                  COALESCE(SUM(t.quality_status = 'PASS'), 0) AS pass_tasks,
                  COALESCE(SUM(CASE WHEN t.quality_status = 'PASS' THEN t.cost_usd END), 0)
                    AS pass_cost
           FROM tasks t WHERE ${w.sql} GROUP BY key`
        : `SELECT r.model AS key, COUNT(DISTINCT r.task_id) AS tasks,
                  COALESCE(SUM(r.seq = 1 AND t.first_try_pass IS NOT NULL), 0) AS first_try_checked,
                  COALESCE(SUM(r.seq = 1 AND t.first_try_pass = 1), 0) AS first_try_pass,
                  COALESCE(SUM(r.seq = last.seq AND t.quality_status = 'PASS'), 0) AS pass_tasks,
                  COALESCE(SUM(CASE WHEN r.seq = last.seq AND t.quality_status = 'PASS'
                                    THEN t.cost_usd END), 0) AS pass_cost
           FROM task_model_runs r
           JOIN tasks t ON t.id = r.task_id
           JOIN (SELECT task_id, MAX(seq) AS seq FROM task_model_runs GROUP BY task_id) last
             ON last.task_id = r.task_id
           WHERE ${w.sql} GROUP BY key`;
    return this.db.prepare(sql).all(...w.args) as unknown as UsageTaskRow[];
  }
}

/** WHERE clause of a usage filter; `timeColumn` is the column `since` applies to. */
function usageWhere(f: UsageFilter, timeColumn: string): { sql: string; args: string[] } {
  const parts: string[] = ["1 = 1"];
  const args: string[] = [];
  if (f.sessionId) {
    parts.push("t.owner_session_id = ?");
    args.push(f.sessionId);
  }
  if (f.projectId) {
    parts.push("t.project_id = ?");
    args.push(f.projectId);
  }
  if (f.since) {
    parts.push(`${timeColumn} >= ?`);
    args.push(f.since);
  }
  return { sql: parts.join(" AND "), args };
}
