export const TASK_STATUSES = [
  "queued",
  "planning",
  "running",
  "needs_input",
  "checking",
  "done",
  "failed",
  "cancelled",
  "interrupted",
  "orphaned",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Statuses where no worker is active; `done` and `failed` can still be reopened by `send`. */
export const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set(["done", "failed", "cancelled"]);

/** Allowed transitions; the session manager rejects anything else. */
export const TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  queued: ["planning", "running", "cancelled"],
  planning: ["needs_input", "running", "failed", "cancelled", "interrupted", "orphaned"],
  running: ["needs_input", "checking", "failed", "cancelled", "interrupted", "orphaned"],
  // interrupted: hub stopped while waiting for an answer (the question stays open, FR-106);
  // failed: the worker died while waiting.
  needs_input: ["planning", "running", "failed", "cancelled", "interrupted", "orphaned"],
  checking: ["done", "failed", "running", "interrupted"],
  // done = ready to merge, not irreversible: `send` reopens it for rework in the same Pi
  // session (stage 2 spec D-102).
  done: ["running"],
  failed: ["queued", "running"], // queued: escalation creates a new run; running: `send` continues the same Pi session (spec D-007)
  cancelled: [],
  interrupted: ["running", "cancelled", "orphaned"],
  // Stage 4 FR-306, D-308: only tasks waiting for a person become orphaned; adopt returns them
  // to the status they had (`status_before_orphan`).
  orphaned: ["running", "planning", "cancelled", "needs_input", "interrupted"],
};

export type QualityStatus = "PASS" | "FAIL" | "SKIPPED";
export type Role = string; // roles are configured (design, analysis, code, review, docs, ...)
export type RoutedBy = "architect" | "rules" | "system_one" | "escalation";
export type DelegationMode = "on" | "off";
/** Senior clients the hub knows (antigravity and zcode — spec 2026-12-02, protocol 1.1). */
export const CLIENT_KINDS = ["claude-code", "codex", "mcp", "antigravity", "zcode"] as const;
export type ClientKind = (typeof CLIENT_KINDS)[number];

export function isClientKind(v: unknown): v is ClientKind {
  return typeof v === "string" && (CLIENT_KINDS as readonly string[]).includes(v);
}
