import type { TaskBoardRow, TaskStatus } from "@pi-hub/protocol";
import type { BoardTaskRow } from "../storage/repos.js";

/**
 * The project board (stage 4 FR-301, FR-305, D-302): what other sessions of the project are
 * doing, and which tasks lost their owner. Pure functions over `Repos.boardForProject` rows.
 */
export const MAX_LINE_BYTES = 300;
const TEXT_CHARS = 80;
/** Finished tasks of a disconnected owner stay on the board this long (FR-301 scenario 2). */
export const FINISHED_VISIBLE_MS = 24 * 3600_000;

/** Statuses of a task someone is still working on or waiting for. */
export const BOARD_ACTIVE: ReadonlySet<TaskStatus> = new Set([
  "queued",
  "planning",
  "running",
  "needs_input",
  "checking",
  "interrupted",
  "orphaned",
]);

const ownerGone = (t: BoardTaskRow) => t.owner_disconnected_at !== null;
/** A finished task whose worktree holds uncommitted changes: unfinished work (ADR-0016). */
const leftWork = (t: BoardTaskRow) => t.worktree_dirty === 1 && !BOARD_ACTIVE.has(t.status);

function recentlyFinished(t: BoardTaskRow, now: number): boolean {
  if (t.status !== "done" && t.status !== "failed") return false;
  const at = Date.parse(t.finished_at ?? t.created_at);
  return Number.isFinite(at) && now - at <= FINISHED_VISIBLE_MS;
}

/**
 * Tasks a disconnected session left behind that need a new owner (FR-304): unfinished ones and
 * finished ones with uncommitted changes in the worktree. A clean finished task needs no owner —
 * its result is open to the project (`result`, FR-302) and stays on the board for a day.
 */
export function ownerless(rows: readonly BoardTaskRow[], sessionId: string) {
  return rows.filter(
    (t) =>
      t.owner_session_id !== sessionId &&
      ownerGone(t) &&
      (BOARD_ACTIVE.has(t.status) || leftWork(t)),
  );
}

/** Other sessions' tasks for `status`: active ones, plus recent ones of disconnected owners. */
export function boardRows(
  rows: readonly BoardTaskRow[],
  sessionId: string,
  now = Date.now(),
  limit = 50,
): TaskBoardRow[] {
  return rows
    .filter(
      (t) =>
        t.owner_session_id !== sessionId &&
        (BOARD_ACTIVE.has(t.status) || (ownerGone(t) && (recentlyFinished(t, now) || leftWork(t)))),
    )
    .slice(0, limit)
    .map((t) => ({
      task_id: t.id,
      client: t.owner_client,
      status: t.status,
      text: shortText(t.task_text, TEXT_CHARS),
      owner: ownerGone(t) ? "disconnected" : "other",
      ...(t.status === "queued" && t.queue_reason ? { queue_reason: t.queue_reason } : {}),
    }));
}

/**
 * «в проекте уже идут: t_0101 (claude-code, running) «…»; …» for the `start` answer — other
 * sessions' active tasks, at most 5 and «и ещё N», at most 300 bytes. null if none.
 */
export function startLine(rows: readonly BoardTaskRow[], sessionId: string): string | null {
  const others = rows.filter((t) => t.owner_session_id !== sessionId && BOARD_ACTIVE.has(t.status));
  if (!others.length) return null;
  const head = "в проекте уже идут: ";
  const parts: string[] = [];
  for (const [i, t] of others.entries()) {
    const more = others.length - i - 1;
    const suffix = more ? `; и ещё ${more}` : "";
    const prefix = `${t.id} (${t.owner_client}, ${t.status}) «`;
    const room =
      MAX_LINE_BYTES - Buffer.byteLength(`${head}${[...parts, prefix].join("; ")}»${suffix}`);
    if (i >= 5 || room < 12) {
      return `${head}${parts.join("; ")}; и ещё ${others.length - i}`;
    }
    parts.push(`${prefix}${fitBytes(shortText(t.task_text, 40), room)}»`);
  }
  return head + parts.join("; ");
}

/**
 * «задачи без владельца: t_0102, t_0105 (правки не закоммичены) — забрать через adopt», at most
 * 300 bytes.
 */
export function ownerlessLine(rows: readonly BoardTaskRow[], sessionId: string): string | null {
  // finished work left uncommitted is named so: the senior must not lose it (ADR-0016)
  const ids = ownerless(rows, sessionId).map((t) =>
    leftWork(t) ? `${t.id} (правки не закоммичены)` : t.id,
  );
  if (!ids.length) return null;
  const head = "задачи без владельца: ";
  const tail = " — забрать через adopt";
  const shown: string[] = [];
  for (const [i, id] of ids.entries()) {
    const more = ids.length - i - 1;
    const line = head + [...shown, id].join(", ") + (more ? ` и ещё ${more}` : "") + tail;
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      return `${head}${shown.join(", ")} и ещё ${ids.length - i}${tail}`;
    }
    shown.push(id);
  }
  return head + shown.join(", ") + tail;
}

function shortText(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function fitBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let t = text;
  while (t.length > 1 && Buffer.byteLength(`${t}…`) > maxBytes) t = t.slice(0, -1);
  return `${t}…`;
}
