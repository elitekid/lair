// Worktree view request types included in AppRequest in contracts.ts.

export type WorktreeReadRequest =
  /**
   * Read one worktree's current state. Returns WorktreeStatus.
   */
  | { kind: 'worktree-status'; worktreeId: string }
  /** Read one page of worktrees and isolated copies (phone worktrees.list). Use history.list-worktrees logic excluding temporary chats. Return items, matched and nextOffset. */
  | { kind: 'worktree-list'; worktreeId?: string; query?: string; offset?: number };
