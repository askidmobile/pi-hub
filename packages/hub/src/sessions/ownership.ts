import type { OpenQuestion, TaskStatus } from "@pi-hub/protocol";
import type { Logger } from "pino";
import { HubError } from "../errors.js";
import type { Notifier } from "../notify/notifier.js";
import type { Repos, TaskPatch, TaskRow } from "../storage/repos.js";
import { toOpenQuestion } from "../tasks/questions.js";

/**
 * Who owns a task when sessions come and go (stage 4 FR-303, FR-304, FR-306, D-303, D-308).
 *
 * A session counts as connected until the grace period after its socket closed runs out
 * (`senior_sessions.disconnected_at`, set by the daemon). Then:
 * - its tasks are «ownerless»: any session of the project may `adopt` them at once;
 * - a task waiting for a person (`needs_input`, `interrupted`) that nobody adopts within
 *   `orphan_after_minutes` becomes `orphaned`, and the user is notified;
 * - running tasks keep running; finished ones keep their status.
 * `adopt` of an orphan returns it to the status it had.
 */
export interface AdoptResult {
  task_id: string;
  status: TaskStatus;
  from_client: string;
  disconnected_minutes: number | null;
  question?: OpenQuestion;
}

export class Ownership {
  constructor(
    private readonly deps: {
      repos: Repos;
      transition: (taskId: string, to: TaskStatus, patch?: TaskPatch) => boolean;
      notifier: Notifier;
      orphanAfterMinutes: number;
      notifyAfterMinutes: number;
      logger: Logger;
    },
  ) {}

  adopt(sessionId: string, taskId: string, now = Date.now()): AdoptResult {
    const { repos } = this.deps;
    const session = repos.getSession(sessionId);
    const task = repos.getTask(taskId);
    if (!session || !task || !session.project_id || task.project_id !== session.project_id) {
      throw new HubError("not_found", `задача ${taskId} не найдена в проекте этой сессии`);
    }
    if (task.owner_session_id === sessionId) {
      throw new HubError("bad_state", `задача ${taskId} уже ваша`);
    }
    const owner = repos.getSession(task.owner_session_id);
    if (!owner?.disconnected_at && task.status !== "orphaned") {
      throw new HubError(
        "bad_state",
        `владелец задачи ${taskId} подключён (${owner?.client ?? "?"}): забрать можно только задачу отключённой сессии`,
      );
    }
    if (!repos.setOwner(taskId, sessionId, task.owner_session_id)) {
      const now2 = repos.getTask(taskId);
      const winner = now2 ? repos.getSession(now2.owner_session_id) : undefined;
      throw new HubError(
        "bad_state",
        `задачу ${taskId} уже забрала другая сессия (${winner?.client ?? "?"})`,
      );
    }
    if (task.status === "orphaned") {
      const back = task.status_before_orphan ?? "interrupted";
      this.deps.transition(taskId, back, { status_before_orphan: null });
    }
    this.deps.logger.info(
      { task_id: taskId, senior_session_id: sessionId, from_session_id: task.owner_session_id },
      "task adopted",
    );
    const after = repos.getTask(taskId) as TaskRow;
    const open = repos.openQuestion(taskId);
    const goneAt = owner?.disconnected_at ? Date.parse(owner.disconnected_at) : Number.NaN;
    return {
      task_id: taskId,
      status: after.status,
      from_client: owner?.client ?? "?",
      disconnected_minutes: Number.isFinite(goneAt)
        ? Math.max(0, Math.round((now - goneAt) / 60_000))
        : null,
      ...(open ? { question: toOpenQuestion(open) } : {}),
    };
  }

  /**
   * Orphans and long-waiting questions (FR-306, FR-322): at hub start and once a minute.
   * Returns the ids that became orphaned.
   */
  sweep(now = Date.now()): string[] {
    const { repos } = this.deps;
    const orphaned: string[] = [];
    const orphanMs = this.deps.orphanAfterMinutes * 60_000;
    for (const t of repos.listTasksByStatus(["needs_input", "interrupted"])) {
      const owner = repos.getSession(t.owner_session_id);
      const goneAt = owner?.disconnected_at ? Date.parse(owner.disconnected_at) : Number.NaN;
      if (!Number.isFinite(goneAt) || now - goneAt < orphanMs) continue;
      const before = t.status as "needs_input" | "interrupted";
      if (!this.deps.transition(t.id, "orphaned", { status_before_orphan: before })) continue;
      orphaned.push(t.id);
      if (!repos.claimNotification(t.id, "orphaned")) {
        this.deps.notifier.send({
          kind: "orphaned",
          task_id: t.id,
          text: `${t.id} осталась без владельца (${owner?.client ?? "?"} отключён): забрать — /workers adopt ${t.id}`,
        });
      }
    }
    const waitMs = this.deps.notifyAfterMinutes * 60_000;
    for (const t of repos.listTasksByStatus(["needs_input"])) {
      const q = repos.openQuestion(t.id);
      if (!q || now - Date.parse(q.asked_at) < waitMs) continue;
      if (repos.claimNotification(t.id, "question_waiting")) continue;
      this.deps.notifier.send({
        kind: "question_waiting",
        task_id: t.id,
        text: `${t.id} ждёт ответа на вопрос больше ${this.deps.notifyAfterMinutes} мин`,
      });
    }
    if (orphaned.length) this.deps.logger.warn({ orphaned }, "tasks orphaned");
    return orphaned;
  }
}
