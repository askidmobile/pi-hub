import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type OpenQuestion,
  type ResultEnvelope,
  type TaskBoardRow,
  type TaskStatus,
  type TaskSummaryRow,
  TRANSITIONS,
  type UsageReport,
} from "@pi-hub/protocol";
import { HubError } from "../errors.js";
import { Notifier } from "../notify/notifier.js";
import { gitNetworkEnv } from "../pi-rpc/launcher.js";
import { providerKeyEnv } from "../pi-rpc/provider-env.js";
import { QualityGate } from "../quality/quality-gate.js";
import { ModelSelectionError } from "../router/model-resolver.js";
import { RoleRouter, type RouteResult, UNAVAILABLE } from "../router/role-router.js";
import { HttpSystemOne } from "../router/system-one/adapter.js";
import { type AdoptResult, Ownership } from "../sessions/ownership.js";
import { projectIdFor, type TaskPatch, type TaskRow } from "../storage/repos.js";
import { gitTopLevel } from "../workspaces/repo.js";
import { boardRows, ownerlessLine, startLine } from "./board.js";
import { buildEnvelope, costLine, summaryRow } from "./envelope.js";
import { answerAsMessage, toOpenQuestion } from "./questions.js";
import { pickNext } from "./scheduler.js";
import {
  buildUsageReport,
  periodStart,
  type ReportPeriod,
  type ReportScope,
} from "./usage-report.js";
import { type RunMode, type RunnerDeps, WorkerRun } from "./worker-runner.js";
import { type SweptWorktree, sweepWorktrees } from "./worktree-sweep.js";

const OWNERLESS_FOOTER_MS = 10 * 60_000;

/** Statuses in which a task is still moving on its own. */
export const ACTIVE_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "queued",
  "planning",
  "running",
  "checking",
]);

export interface StartInput {
  task: string;
  role?: string | undefined;
  model?: string | undefined;
  repo: string;
  base_branch: string;
  /** Plan first: the task starts in `planning` and asks with its plan (FR-125). */
  clarify?: boolean | undefined;
  /** Remote session: branch and commit on the senior's machine right now (stage 4 FR-312). */
  local_head?: { branch: string; commit: string } | undefined;
}

export interface StartResult {
  task_id: string;
  status: TaskStatus;
  model: string;
  route_reason: string;
  warnings: string[];
  /** «в проекте уже идут: …» — other sessions' active tasks (stage 4 FR-301). */
  in_project?: string;
}

export interface WaitResult {
  task_id: string;
  status: TaskStatus;
  summary?: string;
  cost_line?: string;
  failure_reason?: string;
  /** The open question while the task is in `needs_input` (FR-103). */
  question?: OpenQuestion;
}

export interface SendResult {
  task_id: string;
  status: TaskStatus;
  warnings?: string[];
}

/** Statuses `send` accepts (stage 2 FR-104..FR-106). */
const SENDABLE: ReadonlySet<TaskStatus> = new Set(["needs_input", "done", "failed", "interrupted"]);
export const MERGED_BRANCH_WARNING = "ветка уже слита: новые коммиты нужно слить заново";

export type TaskServiceDeps = Omit<RunnerDeps, "transition" | "quality"> & {
  /** One gate per hub: it holds the per-project lock (FR-114). */
  quality?: QualityGate;
  /** Role selection; default: rules plus System One from config (stage 3 FR-220). */
  router?: RoleRouter;
  /** User notifications (stage 4 FR-322); default: logs/notify.log + desktop. */
  notifier?: Notifier;
};

export interface TaskServiceEvents {
  changed: [taskId: string, status: TaskStatus];
}

/**
 * The hub's task API (scenarios 1, 3, 4 of the stage 1 spec). The MCP facade calls only this.
 * All status changes go through `transition()`, validated against TRANSITIONS (FR-014).
 */
export class TaskService extends EventEmitter<TaskServiceEvents> {
  private readonly runs = new Map<string, WorkerRun>();
  private readonly pending = new Map<string, RunMode>();
  private closed = false;
  /** When each session last got the «задачи без владельца» footer (FR-305). */
  private readonly ownerlessShown = new Map<string, number>();

  private readonly quality: QualityGate;
  private readonly router: RoleRouter;
  private readonly ownership: Ownership;
  private sweepTimer: NodeJS.Timeout | undefined;
  private worktreeSweep: Promise<SweptWorktree[]> | undefined;

  constructor(private readonly deps: TaskServiceDeps) {
    super();
    this.setMaxListeners(0);
    this.router = deps.router ?? defaultRouter(deps.config, deps.secrets);
    this.ownership = new Ownership({
      repos: deps.repos,
      transition: (id, to, p) => this.transition(id, to, p),
      notifier: deps.notifier ?? new Notifier(join(deps.paths.logsDir, "notify.log")),
      orphanAfterMinutes: deps.config.orphan_after_minutes,
      notifyAfterMinutes: deps.config.notify_user_after_minutes,
      logger: deps.logger,
    });
    this.quality =
      deps.quality ??
      new QualityGate({
        wm: deps.wm,
        repos: deps.repos,
        logsDir: deps.paths.logsDir,
        logger: deps.logger,
        timeoutMs: deps.timing?.qualityTimeoutMs,
        buildLock: deps.config.limits.build_lock,
      });
  }

  // --- status machine ---

  transition(taskId: string, to: TaskStatus, patch: TaskPatch = {}): boolean {
    const task = this.deps.repos.getTask(taskId);
    if (!task) return false;
    if (!TRANSITIONS[task.status].includes(to)) {
      this.deps.logger.error(
        { task_id: taskId, from: task.status, to },
        "invalid status transition ignored",
      );
      return false;
    }
    this.deps.repos.updateTask(taskId, { ...patch, status: to });
    this.emit("changed", taskId, to);
    // A task waiting for an answer frees its slot (plan PD-101).
    if (to === "needs_input") setImmediate(() => this.pump());
    return true;
  }

  // --- API ---

  async start(sessionId: string, input: StartInput): Promise<StartResult> {
    const session = this.deps.repos.getSession(sessionId);
    if (!session) throw new HubError("not_found", `session ${sessionId} not found`);
    if (session.mode !== "on") {
      throw new HubError(
        "delegation_off",
        "режим архитектора выключен: включите его командой /architect on",
      );
    }
    // A remote session names a path on the senior's machine: its clone here was matched by
    // `origin` at connect (stage 4 FR-308).
    const relay = session.relay === 1;
    const repoRoot = relay
      ? (this.deps.repos.getProject(session.project_id ?? "")?.repo_root ?? null)
      : await gitTopLevel(resolve(input.repo));
    if (!repoRoot) throw new HubError("not_a_repo", `${input.repo} не git-репозиторий`);
    if (!this.deps.config.allowed_repos.includes(repoRoot)) {
      throw new HubError(
        "repo_not_allowed",
        `репозиторий ${repoRoot} не подключён к pi-hub: выполните в shell pi-hub repo add ${repoRoot} (команда /connect)`,
      );
    }
    const remoteBase = relay
      ? await this.remoteBase(repoRoot, input.base_branch, input.local_head)
      : null;
    if (!relay && !(await this.deps.wm.resolveCommit(repoRoot, input.base_branch))) {
      throw new HubError("base_not_found", `ветка ${input.base_branch} не найдена в ${repoRoot}`);
    }
    let routed: RouteResult;
    try {
      routed = await this.router.route({ task: input.task, model: input.model, role: input.role });
    } catch (e) {
      if (e instanceof ModelSelectionError) throw new HubError("model", e.message);
      throw e;
    }
    const choice = routed.choice;
    const keyVar = providerKeyEnv(choice.provider);
    if (keyVar && !this.deps.secrets[keyVar]) {
      throw new HubError(
        "missing_key",
        `нет ключа провайдера ${choice.provider}: задайте ${keyVar} в ~/.pi-hub/.env`,
      );
    }
    const project = this.deps.repos.upsertProject(repoRoot, null);
    const warnings = remoteBase
      ? remoteBase.warnings
      : await this.deps.wm.staleBaseReasons(repoRoot, input.base_branch);
    const task = this.deps.repos.insertTask({
      owner_session_id: sessionId,
      project_id: project.id,
      task_text: input.task,
      base_branch: input.base_branch,
      role: choice.role,
      model: choice.ref,
      routed_by: choice.routedBy,
      route_reason: choice.reason,
    });
    if (warnings.length)
      this.deps.repos.updateTask(task.id, { warnings_json: JSON.stringify(warnings) });
    if (remoteBase) this.deps.repos.updateTask(task.id, { base_commit: remoteBase.commit });
    if (this.router.smart && !input.model && !input.role) this.logRoute(task.id, routed);
    this.deps.logger.info(
      { task_id: task.id, senior_session_id: sessionId, model: choice.ref },
      "task created",
    );
    this.pending.set(task.id, { kind: "fresh", clarify: input.clarify === true });
    this.pump();
    const status = this.deps.repos.getTask(task.id)?.status ?? "queued";
    const line = startLine(this.deps.repos.boardForProject(project.id), sessionId);
    return {
      task_id: task.id,
      status,
      model: choice.ref,
      route_reason: choice.reason,
      warnings,
      ...(line ? { in_project: line } : {}),
    };
  }

  /**
   * The base of a remote task (stage 4 FR-312, plan PD-404): `git fetch` the clone, then the
   * laptop's commit when `base_branch` is the laptop's current branch, else `origin/<branch>`.
   * A commit the build-box cannot see is a refusal: the senior must push it first.
   */
  private async remoteBase(
    repoRoot: string,
    baseBranch: string,
    head: { branch: string; commit: string } | undefined,
  ): Promise<{ commit: string; warnings: string[] }> {
    const warnings: string[] = [];
    try {
      await this.deps.wm.fetchOrigin(repoRoot, gitNetworkEnv());
    } catch (e) {
      warnings.push(
        `git fetch на хабе не удался, база взята из уже известных коммитов: ${(e as Error).message}`,
      );
    }
    if (head && head.branch === baseBranch) {
      const commit = await this.deps.wm.resolveCommit(repoRoot, head.commit);
      if (!commit) {
        throw new HubError(
          "base_not_pushed",
          `запушьте ветку ${baseBranch}: коммита ${head.commit.slice(0, 12)} нет на хабе и после git fetch`,
        );
      }
      return { commit, warnings };
    }
    const commit = await this.deps.wm.resolveCommit(repoRoot, `refs/remotes/origin/${baseBranch}`);
    if (!commit) {
      throw new HubError(
        "base_not_pushed",
        `запушьте ветку ${baseBranch}: в origin клона ${repoRoot} её нет и после git fetch`,
      );
    }
    return { commit, warnings };
  }

  /** Open worker questions of the session's tasks, per task (stage 2 FR-107). */
  pendingQuestions(sessionId: string): { task_id: string; count: number }[] {
    const counts = new Map<string, number>();
    for (const q of this.deps.repos.openQuestionsForSession(sessionId)) {
      counts.set(q.task_id, (counts.get(q.task_id) ?? 0) + 1);
    }
    return [...counts].map(([task_id, count]) => ({ task_id, count }));
  }

  /**
   * A System One decision: a router step of the task (FR-222, PD-206) and a line in
   * `logs/router.log` (doctor counts failures in a row, FR-224).
   */
  private logRoute(taskId: string, routed: RouteResult): void {
    if (routed.request) {
      this.deps.accounting.recordRouterStep(taskId, this.router.provider, routed.request);
    }
    const ok = !routed.choice.reason.startsWith(UNAVAILABLE);
    try {
      mkdirSync(this.deps.paths.logsDir, { recursive: true });
      appendFileSync(
        join(this.deps.paths.logsDir, "router.log"),
        `${JSON.stringify({
          time: new Date().toISOString(),
          task_id: taskId,
          ok,
          role: routed.choice.role,
          model: routed.request?.model,
          latency_ms: routed.request?.latencyMs,
          reason: routed.choice.reason,
        })}\n`,
      );
    } catch {
      // the router log must never break start
    }
    if (!ok)
      this.deps.logger.warn(
        { task_id: taskId, reason: routed.choice.reason },
        "system one unavailable",
      );
  }

  /** Spending of the session, its project or all tasks over a period (stage 3 FR-206). */
  usageReport(sessionId: string, scope: ReportScope, period: ReportPeriod): UsageReport {
    const session = this.deps.repos.getSession(sessionId);
    if (!session) throw new HubError("not_found", `session ${sessionId} not found`);
    if (session.mode !== "on") {
      throw new HubError(
        "delegation_off",
        "режим архитектора выключен: включите его командой /architect on",
      );
    }
    if (scope === "project" && !session.project_id) {
      throw new HubError(
        "bad_state",
        "сессия не привязана к проекту: используйте scope session или all",
      );
    }
    const since = periodStart(period);
    const filter =
      scope === "session"
        ? { sessionId, since }
        : scope === "project"
          ? { projectId: session.project_id as string, since }
          : { since };
    return buildUsageReport(this.deps.repos, { scope, period, filter });
  }

  /** A session without a project sees each task's repository (spec FR-C17). */
  status(sessionId: string): TaskSummaryRow[] {
    const tasks = this.deps.repos.listTasksByOwner(sessionId);
    if (this.deps.repos.getSession(sessionId)?.project_id) return tasks.map(summaryRow);
    return tasks.map((t) => {
      const repo = this.deps.repos.getProject(t.project_id)?.repo_root;
      return { ...summaryRow(t), ...(repo ? { repo } : {}) };
    });
  }

  /**
   * Other sessions' tasks of the session's project (stage 4 FR-301), or of `repo`'s project:
   * a session without a project names it per call (spec D-C12). A relay session's paths are on
   * the senior's machine, so it always uses its own project.
   */
  async board(sessionId: string, repo?: string): Promise<TaskBoardRow[]> {
    const session = this.deps.repos.getSession(sessionId);
    let projectId = session?.project_id ?? null;
    if (repo && session?.relay !== 1) {
      const root = await gitTopLevel(resolve(repo));
      if (!root) throw new HubError("not_a_repo", `${repo} не git-репозиторий`);
      projectId = projectIdFor(root);
    }
    return projectId ? boardRows(this.deps.repos.boardForProject(projectId), sessionId) : [];
  }

  /**
   * «задачи без владельца: …» for the footer (FR-305): on the first answer after the session
   * appears in this hub, then at most once per 10 minutes.
   */
  ownerlessFooter(sessionId: string, now = Date.now()): string | null {
    const last = this.ownerlessShown.get(sessionId);
    if (last !== undefined && now - last < OWNERLESS_FOOTER_MS) return null;
    const projectId = this.deps.repos.getSession(sessionId)?.project_id;
    if (!projectId) return null;
    const line = ownerlessLine(this.deps.repos.boardForProject(projectId), sessionId);
    if (line) this.ownerlessShown.set(sessionId, now);
    return line;
  }

  /** Take over a task of a disconnected session of the project (stage 4 FR-304). */
  adopt(sessionId: string, taskId: string): AdoptResult {
    const session = this.deps.repos.getSession(sessionId);
    if (!session) throw new HubError("not_found", `session ${sessionId} not found`);
    if (session.mode !== "on") {
      throw new HubError(
        "delegation_off",
        "режим архитектора выключен: включите его командой /architect on",
      );
    }
    const r = this.ownership.adopt(sessionId, taskId);
    // the task's questions now go to another session: hook states change (FR-309)
    this.emit("changed", taskId, r.status);
    return r;
  }

  /** Orphans and long-waiting questions (FR-306, FR-322). */
  sweepOwnership(now = Date.now()): string[] {
    return this.ownership.sweep(now);
  }

  /** Worktrees of merged or long-finished tasks (ADR-0016 addendum); one sweep at a time. */
  sweepWorktrees(now = Date.now()): Promise<SweptWorktree[]> {
    if (!this.worktreeSweep) {
      this.worktreeSweep = sweepWorktrees({
        repos: this.deps.repos,
        wm: this.deps.wm,
        logger: this.deps.logger,
        now,
      }).finally(() => {
        this.worktreeSweep = undefined;
      });
    }
    return this.worktreeSweep;
  }

  /** The daemon runs the sweeps at start and every `everyMs`. */
  startSweeps(everyMs = 60_000): void {
    const sweep = () => {
      try {
        this.sweepOwnership();
      } catch (e) {
        this.deps.logger.error({ err: e }, "ownership sweep failed");
      }
      this.sweepWorktrees().catch((e) =>
        this.deps.logger.error({ err: e }, "worktree sweep failed"),
      );
    };
    sweep();
    this.sweepTimer = setInterval(sweep, everyMs);
    this.sweepTimer.unref();
  }

  async result(sessionId: string, taskId: string): Promise<ResultEnvelope> {
    const task = this.visible(sessionId, taskId);
    let changed: string[] = [];
    if (task.worktree_path && task.base_commit && existsSync(task.worktree_path)) {
      changed = await this.deps.wm
        .changedFiles(task.worktree_path, task.base_commit)
        .catch(() => []);
    } else if (task.branch && task.base_commit) {
      // the worktree was removed (sweep, or by hand after the merge): the branch keeps the work
      const project = this.deps.repos.getProject(task.project_id);
      if (project) {
        changed = await this.deps.wm
          .branchFiles(project.repo_root, task.branch, task.base_commit)
          .catch(() => []);
      }
    }
    return buildEnvelope({
      task,
      usage: this.deps.accounting.usage(task.id),
      sessionTotalUsd: this.deps.accounting.sessionTotal(sessionId),
      sessionUnknownSteps: this.deps.accounting.sessionUnknownSteps(sessionId),
      changedFiles: changed,
      questions: this.deps.repos.countQuestions(task.id),
      models: this.deps.repos.modelRuns(task.id).map((r) => r.model),
    });
  }

  /** Long poll: resolves when the task leaves the active statuses or after `timeoutMs`. */
  waitFor(sessionId: string, taskId: string, timeoutMs: number): Promise<WaitResult> {
    this.owned(sessionId, taskId);
    return new Promise((resolveWait) => {
      const finish = () => {
        clearTimeout(timer);
        this.off("changed", onChange);
        resolveWait(this.waitResult(sessionId, taskId));
      };
      const onChange = (id: string, status: TaskStatus) => {
        if (id === taskId && !ACTIVE_STATUSES.has(status)) finish();
      };
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      this.on("changed", onChange);
      const now = this.deps.repos.getTask(taskId);
      if (now && !ACTIVE_STATUSES.has(now.status)) finish();
    });
  }

  waitResult(sessionId: string, taskId: string): WaitResult {
    const task = this.owned(sessionId, taskId);
    const out: WaitResult = { task_id: task.id, status: task.status };
    if (task.status === "done" || task.status === "failed") {
      out.summary = task.summary ?? "";
      out.cost_line = costLine(
        task,
        this.deps.accounting.usage(task.id),
        this.deps.accounting.sessionTotal(sessionId),
        this.deps.accounting.sessionUnknownSteps(sessionId),
      );
    }
    if (task.failure_reason) out.failure_reason = task.failure_reason;
    if (task.status === "needs_input") {
      const q = this.deps.repos.openQuestion(task.id);
      if (q) out.question = toOpenQuestion(q);
    }
    return out;
  }

  /** Stops the worker (≤ grace), keeps the worktree and branch (spec scenario 3). */
  async cancel(
    sessionId: string,
    taskId: string,
  ): Promise<{ task_id: string; status: TaskStatus }> {
    const task = this.owned(sessionId, taskId);
    if (!TRANSITIONS[task.status].includes("cancelled")) {
      throw new HubError("bad_state", `задачу в статусе ${task.status} нельзя отменить`);
    }
    this.pending.delete(taskId);
    this.transition(taskId, "cancelled", { finished_at: new Date().toISOString() });
    const open = this.deps.repos.openQuestion(taskId);
    if (open) this.deps.repos.closeQuestion(open.id);
    const run = this.runs.get(taskId);
    if (run) await run.cancel();
    return { task_id: taskId, status: "cancelled" };
  }

  /**
   * `send` (stage 2 FR-104..FR-106, FR-123; stage 1 D-007):
   * - `needs_input` with a live worker: the answer to the open question;
   * - `done`: rework in the same Pi session and branch, with a warning if already merged;
   * - `interrupted` / `failed`: continue the same Pi session; an open question left by a hub
   *   restart is answered and passed to the worker as text.
   */
  async send(sessionId: string, taskId: string, message: string): Promise<SendResult> {
    const task = this.owned(sessionId, taskId);
    const { repos } = this.deps;
    const run = this.runs.get(taskId);
    const open = repos.openQuestion(taskId);
    if (task.status === "needs_input" && run?.canAnswer && open) {
      run.answer(open, message);
      return { task_id: taskId, status: repos.getTask(taskId)?.status ?? task.status };
    }
    if (!SENDABLE.has(task.status)) {
      throw new HubError(
        "bad_state",
        `send принимает задачи needs_input, done, failed или interrupted; статус ${task.status}`,
      );
    }
    if (run && task.status === "needs_input") {
      throw new HubError("bad_state", "воркер ещё не готов принять ответ, повторите send");
    }
    // done / failed / interrupted: the run may still be stopping Pi.
    if (run) await run.done;
    if (this.runs.has(taskId)) throw new HubError("bad_state", "задача ещё выполняется");
    const warnings: string[] = [];
    let text = message;
    if (open) {
      repos.answerQuestion(open.id, message, "senior");
      text = answerAsMessage(open, message);
    }
    const patch: TaskPatch = { attempt: task.attempt + 1, failure_reason: null, finished_at: null };
    if (task.status === "done") {
      if (await this.isMerged(task)) warnings.push(MERGED_BRANCH_WARNING);
      // A new finalization computes the warnings again.
      patch.warnings_json = JSON.stringify(warnings);
    }
    repos.updateTask(taskId, patch);
    // Only an interrupted run may still escalate; rework of done/failed stays on its model (FR-203).
    this.pending.set(taskId, {
      kind: "continue",
      message: text,
      escalate: task.status === "interrupted",
    });
    this.launch(taskId);
    const status = repos.getTask(taskId)?.status ?? task.status;
    return { task_id: taskId, status, ...(warnings.length ? { warnings } : {}) };
  }

  private async isMerged(task: TaskRow): Promise<boolean> {
    const project = this.deps.repos.getProject(task.project_id);
    if (!project || !task.branch || !task.base_branch || !task.base_commit) return false;
    return this.deps.wm
      .isMergedInto(project.repo_root, task.branch, task.base_branch, task.base_commit)
      .catch(() => false);
  }

  // --- scheduling ---

  /**
   * Starts queued tasks while slots are free, oldest first (FR-020). A task waiting for an
   * answer does not hold a slot (plan PD-101).
   */
  pump(): void {
    if (this.closed) return;
    const { limits } = this.deps.config;
    const caps = {
      hub: limits.max_workers_hub,
      project: limits.max_workers_project,
      session: limits.max_workers_session,
    };
    let queued = this.deps.repos.listTasksByStatus(["queued"]).filter((t) => !this.runs.has(t.id));
    for (;;) {
      const decision = pickNext(queued, this.liveRuns(), caps);
      if (!decision.start) {
        this.setQueueReasons(queued, decision.reasons);
        return;
      }
      const next = decision.start;
      this.launch(next.id);
      queued = queued.filter((t) => t.id !== next.id);
      if (!this.runs.has(next.id)) continue; // could not start (status changed): try the rest
    }
  }

  /** Live workers holding a slot, with their session and project (FR-307). */
  private liveRuns(): { owner_session_id: string; project_id: string }[] {
    const out: { owner_session_id: string; project_id: string }[] = [];
    for (const [id, r] of this.runs) {
      if (r.waiting) continue;
      const t = this.deps.repos.getTask(id);
      if (t) out.push({ owner_session_id: t.owner_session_id, project_id: t.project_id });
    }
    return out;
  }

  private setQueueReasons(queued: readonly TaskRow[], reasons: Map<string, string>): void {
    for (const t of queued) {
      const why = reasons.get(t.id) ?? null;
      if (t.queue_reason !== why) this.deps.repos.updateTask(t.id, { queue_reason: why });
    }
  }

  private launch(taskId: string): void {
    if (this.runs.has(taskId) || this.closed) return;
    const mode: RunMode = this.pending.get(taskId) ?? { kind: "fresh" };
    this.pending.delete(taskId);
    const first = mode.kind === "fresh" && mode.clarify ? "planning" : "running";
    if (
      !this.transition(taskId, first, { started_at: new Date().toISOString(), queue_reason: null })
    )
      return;
    const task = this.deps.repos.getTask(taskId) as TaskRow;
    const run = new WorkerRun(
      {
        ...this.deps,
        quality: this.quality,
        transition: (id, to, p) => this.transition(id, to, p),
      },
      task,
      mode,
    );
    this.runs.set(taskId, run);
    void run.done.finally(() => {
      this.runs.delete(taskId);
      this.pump();
    });
  }

  // --- lifecycle ---

  /**
   * On daemon start (FR-022): tasks left running by a dead hub become `interrupted`;
   * queued tasks are scheduled. An open question stays open (stage 2 FR-106). Stored PIDs are never signalled: Pi exits when the hub's
   * stdin pipe closes, and after a reboot the PID may belong to an unrelated process.
   */
  recover(): { interrupted: string[] } {
    const interrupted: string[] = [];
    for (const t of this.deps.repos.listTasksByStatus([
      "running",
      "planning",
      "checking",
      "needs_input",
    ])) {
      if (this.runs.has(t.id)) continue;
      if (t.pid && pidAlive(t.pid)) {
        this.deps.logger.warn(
          { task_id: t.id, pid: t.pid },
          "stored worker pid is alive; not signalled",
        );
      }
      if (this.transition(t.id, "interrupted", { pid: null })) interrupted.push(t.id);
    }
    if (interrupted.length)
      this.deps.logger.warn({ interrupted }, "tasks interrupted by hub restart");
    this.pump();
    return { interrupted };
  }

  /** Graceful hub stop: running tasks become `interrupted` and can be continued with `send`. */
  async shutdown(): Promise<void> {
    this.closed = true;
    clearInterval(this.sweepTimer);
    const runs = [...this.runs.entries()];
    for (const [id] of runs) this.transition(id, "interrupted", { pid: null });
    await Promise.all(runs.map(([, r]) => r.interrupt()));
  }

  /** Only the owner waits for, answers and cancels a task (stage 4 FR-302). */
  private owned(sessionId: string, taskId: string): TaskRow {
    const task = this.visible(sessionId, taskId);
    if (task.owner_session_id !== sessionId) {
      const owner = this.deps.repos.getSession(task.owner_session_id);
      const gone = owner?.disconnected_at ? ", владелец отключён" : "";
      throw new HubError(
        "not_owner",
        `задача ${taskId} принадлежит другой сессии (${owner?.client ?? "?"}${gone}): ` +
          "смотреть — result, забрать — adopt",
      );
    }
    return task;
  }

  /** Own tasks and tasks of the session's project (FR-302: `result` of a neighbour). */
  private visible(sessionId: string, taskId: string): TaskRow {
    const task = this.deps.repos.getTask(taskId);
    const projectId = this.deps.repos.getSession(sessionId)?.project_id;
    if (
      !task ||
      (task.owner_session_id !== sessionId && (!projectId || task.project_id !== projectId))
    ) {
      throw new HubError(
        "not_found",
        `задача ${taskId} не найдена среди задач этой сессии и её проекта`,
      );
    }
    return task;
  }
}

/** Rules plus System One when the smart router is configured. */
export function defaultRouter(
  config: TaskServiceDeps["config"],
  secrets: Readonly<Record<string, string>>,
): RoleRouter {
  const s1 = config.router.system_one;
  const adapter = s1
    ? new HttpSystemOne(s1, s1.api_key_env ? secrets[s1.api_key_env] : undefined)
    : null;
  return new RoleRouter(config, adapter);
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
