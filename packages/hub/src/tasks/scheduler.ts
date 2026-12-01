/**
 * Which queued task starts next (stage 4 FR-307, D-309, D-315).
 *
 * Three limits on live Pi workers: hub, project, senior session (a task waiting for an answer
 * holds no slot, PD-101). The queue goes round the sessions: the next task is the oldest one of
 * the session that has the fewest workers right now, so one session cannot hold every slot of
 * a project. Tasks left waiting get the reason in Russian for `status`.
 */
export interface QueuedTask {
  id: string;
  owner_session_id: string;
  project_id: string;
}

export interface RunningTask {
  owner_session_id: string;
  project_id: string;
}

export interface Limits {
  hub: number;
  project: number;
  session: number;
}

export interface Decision<T extends QueuedTask> {
  start: T | null;
  /** Why each task that does not start waits. */
  reasons: Map<string, string>;
}

function count<K>(items: readonly K[]): Map<K, number> {
  const m = new Map<K, number>();
  for (const k of items) m.set(k, (m.get(k) ?? 0) + 1);
  return m;
}

export function pickNext<T extends QueuedTask>(
  queued: readonly T[],
  running: readonly RunningTask[],
  limits: Limits,
): Decision<T> {
  const reasons = new Map<string, string>();
  const bySession = count(running.map((r) => r.owner_session_id));
  const byProject = count(running.map((r) => r.project_id));
  const blocked = (t: T): string | null => {
    // the narrowest limit that holds this task is the one worth naming
    const p = byProject.get(t.project_id) ?? 0;
    if (p >= limits.project) return `лимит проекта ${p}/${limits.project}`;
    const s = bySession.get(t.owner_session_id) ?? 0;
    if (s >= limits.session) return `лимит сессии ${s}/${limits.session}`;
    if (running.length >= limits.hub) return `лимит хаба ${running.length}/${limits.hub}`;
    return null;
  };
  let best: { task: T; load: number } | null = null;
  for (const t of queued) {
    const why = blocked(t);
    if (why) {
      reasons.set(t.id, why);
      continue;
    }
    const load = bySession.get(t.owner_session_id) ?? 0;
    // queued is oldest first: the first candidate of a session is its oldest one
    if (!best || load < best.load) best = { task: t, load };
  }
  if (best) {
    for (const t of queued)
      if (t !== best.task && !reasons.has(t.id)) reasons.set(t.id, "в очереди");
  }
  return { start: best?.task ?? null, reasons };
}
