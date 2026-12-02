-- Worktree cleanup (ADR-0016 addendum): a finished task whose worktree holds uncommitted changes
-- keeps the worktree and stays on the project board; without an owner it is named in the
-- «задачи без владельца» line. The worktree sweep sets and clears the flag.
ALTER TABLE tasks ADD COLUMN worktree_dirty INTEGER NOT NULL DEFAULT 0 CHECK (worktree_dirty IN (0, 1));
