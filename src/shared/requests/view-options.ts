// View options for document changes, opening chats and @ lists, plus simple toggle requests.
// The backend validates these types and value tables.


/** When no pane is free, grow adds a pane, sidebar leaves the chat unopened in the sidebar and new-set opens it in a new set. */
export const EMPTY_PANE_OPENS = ['grow', 'sidebar', 'new-set'] as const;
export type EmptyPaneOpen = (typeof EMPTY_PANE_OPENS)[number];

/** Composer @ list categories. board and clipboard are reserved and do not affect the current list. */
export const MENTION_KINDS = ['file', 'chat', 'tab', 'mcp', 'changes', 'terminal', 'note', 'board', 'clipboard'] as const;
export type MentionKind = (typeof MENTION_KINDS)[number];

/** The UI reads view options exclusively from Snapshot.viewOptions. */
export interface ViewOptions {
  changeMarks: boolean;
  emptyPaneOpen: EmptyPaneOpen;
  /** Hidden @ list categories. An empty list hides nothing. */
  mentionHidden: MentionKind[];
}

/** Defaults for unsaved view options. */
export const VIEW_OPTION_DEFAULTS: ViewOptions = { changeMarks: true, emptyPaneOpen: 'grow', mentionHidden: [] };

/** Two toggles and view options included in AppRequest in contracts.ts. */
export type AppSettingRequest =
  /** Setting for AI to restart and continue. */
  /** Starting with the next request, source folder chats save standalone outputs in a results folder under the app working directory when enabled. */
  | { kind: 'set-output-folder'; enabled: boolean }
  /**
   * Update only supplied output folder and new worktree locations. null or empty text resets that location to its default under the app working directory.
   * Require absolute paths to existing directories. Reject missing directories without creating them, symlinks, overly broad locations and overlaps with app data. Apply to subsequent requests and new worktrees without moving existing folders or worktrees. Returns Snapshot.
   */
  | { kind: 'set-save-locations'; outputRoot?: string | null; worktreeRoot?: string | null }
  /**
   * Update view settings. changeMarks toggles the button for highlighting AI edits when viewing text and code files (default on). Disabling hides the button and marks and skips revision comparisons.
   * emptyPaneOpen controls requests to open in an empty pane when none is available in the set. grow adds a pane (default), sidebar leaves the chat in the sidebar without opening it and new-set opens it in a new set.
   * mentionHidden replaces the list of types hidden from the composer's @ menu. An empty list shows all types.
   * Update only supplied settings and reject empty updates. Apply immediately across chats, panes and web clients. Returns Snapshot.
   */
  | { kind: 'set-view-options'; changeMarks?: boolean; emptyPaneOpen?: EmptyPaneOpen; mentionHidden?: MentionKind[] };
