import { existsSync } from "node:fs";
import { type TaskStatus, TERMINAL_STATUSES } from "@pi-hub/protocol";
import type { Logger } from "pino";
import type { Repos, TaskRow } from "../storage/repos.js";
import type { WorkspaceManager } from "../workspaces/workspace-manager.js";
import { FINISHED_VISIBLE_MS } from "./board.js";

export type SweepReason = "merged" | "finished";

export interface SweptWorktree {
  task_id: string;
  reason: SweepReason;
}

/**
 * Removes worktrees of finished tasks (ADR-0016 addendum): once the branch is merged into its base
 * branch, or once the task has left the project board (a day after it finished). The branch
 * `pi/<task_id>` stays, so `send` re-creates the worktree from it and `result` reads the files
 * from it. A worktree with uncommitted changes is never removed: the task is marked
 * `worktree_dirty` and stays on the board (and in the «задачи без владельца» line) until the
 * changes are committed or the task is adopted and continued. The removal never forces: git
 * refuses a worktree that got changes after the check, or a locked one, and it stays.
 */
export async function sweepWorktrees(deps: {
  repos: Repos;
  wm: WorkspaceManager;
  logger: Logger;
  now?: number;
}): Promise<SweptWorktree[]> {
  const now = deps.now ?? Date.now();
  const swept: SweptWorktree[] = [];
  const finished = deps.repos.listTasksByStatus([...TERMINAL_STATUSES] as TaskStatus[]);
  const mark = (task: TaskRow, dirty: boolean) => {
    if (task.worktree_dirty !== (dirty ? 1 : 0)) {
      deps.repos.updateTask(task.id, { worktree_dirty: dirty ? 1 : 0 });
    }
  };
  for (const task of finished) {
    const path = task.worktree_path;
    if (!path || !existsSync(path)) {
      mark(task, false);
      continue;
    }
    const project = deps.repos.getProject(task.project_id);
    if (!project) continue;
    const log = { task_id: task.id, senior_session_id: task.owner_session_id, path };
    try {
      const dirty = await deps.wm.isDirty(path);
      if (dirty && !task.worktree_dirty) {
        deps.logger.warn(log, "worktree kept: uncommitted changes");
      }
      mark(task, dirty);
      if (dirty) continue;
      const reason = await reasonToRemove(deps.wm, project.repo_root, task, now);
      if (!reason) continue;
      // a `send` may have restarted the task meanwhile; git itself refuses changes made after
      // the check above, and the folder then stays
      const removed = await deps.wm.removeCleanWorktree(project.repo_root, path, () => {
        const fresh = deps.repos.getTask(task.id);
        return !!fresh && TERMINAL_STATUSES.has(fresh.status);
      });
      if (!removed) continue;
      deps.logger.info({ ...log, reason }, "worktree removed");
      swept.push({ task_id: task.id, reason });
    } catch (e) {
      deps.logger.warn({ ...log, err: e }, "worktree sweep failed");
    }
  }
  return swept;
}

async function reasonToRemove(
  wm: WorkspaceManager,
  repoRoot: string,
  task: TaskRow,
  now: number,
): Promise<SweepReason | null> {
  if (
    task.branch &&
    task.base_branch &&
    task.base_commit &&
    (await wm.isMergedInto(repoRoot, task.branch, task.base_branch, task.base_commit))
  ) {
    return "merged";
  }
  const at = Date.parse(task.finished_at ?? "");
  return Number.isFinite(at) && now - at > FINISHED_VISIBLE_MS ? "finished" : null;
}
