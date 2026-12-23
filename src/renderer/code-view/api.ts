// Interface between the diff editor bundle (code-view.js) and the app UI. The UI imports only these types.
// Load CodeMirror separately when opening the first diff.


/** Conversation quote with a one-based line range and its text */
export interface EditorQuote { from: number; to: number; text: string }

/** Editor cursor or selection in document offsets. Reverse selections have distinct anchor and head positions. */
export interface EditorSelection { anchor: number; head: number }

export interface MergeOptions {
  parent: HTMLElement;
  /** Filename for syntax highlighting */
  name: string;
  original: string;
  current: string;
  /** unstaged allows editing, accepting and reverting hunks. staged is read-only with unstaging. view is read-only. */
  mode: 'unstaged' | 'staged' | 'view';
  /** Start dirty if current differs from the file (restored draft). */
  dirty?: boolean;
  /** Saved file text. If supplied, clear dirty state when the text matches. */
  saved?: () => string;
  dark: boolean;
  /** Reason to block a hunk action on click, such as unsaved edits, or null */
  blocked(): string | null;
  onBlocked(reason: string): void;
  /** Accept updates the original (staged) side to this text. Unstage and revert update the modified side. */
  onAccept(original: string): void;
  onReject(current: string): void;
  onDirty(dirty: boolean): void;
  onSave(): void;
  /** Size to content for multiple files sharing one scroll area in Changes. */
  autoHeight?: boolean;
  /** Override editor defaults with next/previous file navigation on Option+Cmd+Down/Up (Alt+PageDown/PageUp on Windows and Linux). */
  onJump?(direction: 1 | -1): void;
  /** Quote selected lines in the conversation via the chip or Cmd+L. quoteLabel supplies the chip text. */
  onQuote?(quote: EditorQuote): void;
  quoteLabel?: string;
  /**
   * Request a comment on a line range via the gutter plus or the button beside the quote chip. Target only document lines, excluding deleted red lines.
   * The caller owns comment content and state and places boxes with setBlocks on request.
   */
  onComment?(range: EditorQuote): void;
  commentLabel?: string;
}

/** Block below a one-based line range. Place dom unchanged without inspecting it. Reuse when both id and dom match. */
export interface LineBlock { id: string; from: number; to: number; dom: HTMLElement }

export interface MergeHandle {
  /** Replace all blocks below line ranges. Clamp out-of-bounds line numbers to the last line. */
  setBlocks(blocks: LineBlock[]): void;
  text(): string;
  original(): string;
  /** Recompute dirty state against the new saved baseline. Treat a missing baseline as clean. */
  markSaved(): void;
  /** Discard edits and always clear dirty state. */
  discardEdits(): void;
  dirty(): boolean;
  /** Number of changed hunks */
  chunks(): number;
  /** One-based cursor line */
  line(): number;
  focus(): void;
  find(action: 'open' | 'next' | 'previous'): void;
  destroy(): void;
}

/** Quick editor for a single file */
export interface EditorOptions {
  parent: HTMLElement;
  name: string;
  text: string;
  readOnly: boolean;
  dark: boolean;
  /** Start dirty if text differs from the file (restored draft). */
  dirty?: boolean;
  /** Saved file text. If supplied, clear dirty state when the text matches. */
  saved?: () => string;
  /** Initial one-based cursor line. Ignore if selection is supplied. */
  line?: number;
  /** Restore cursor or selection on open, clamped to document length. */
  selection?: EditorSelection;
  onDirty(dirty: boolean): void;
  onSave(): void;
  /** Quote selected lines in the conversation via the chip or Cmd+L. quoteLabel supplies the chip text. */
  onQuote?(quote: EditorQuote): void;
  quoteLabel?: string;
}

export interface EditorHandle {
  text(): string;
  /** Length of text() without materializing the document string. */
  length(): number;
  /** Equivalent to text().slice(from, to), materializing only that range. 0 <= from <= to <= length(). */
  slice(from: number, to: number): string;
  /** Replace [from, to) with insert without saving or moving focus. Supports undo. */
  replace(from: number, to: number, insert: string): void;
  setReadOnly(on: boolean): void;
  markSaved(): void;
  dirty(): boolean;
  line(): number;
  /** Current cursor or selection in document offsets. */
  selection(): EditorSelection;
  /** Place the cursor at the start of the one-based line and center it without moving focus. */
  goto(line: number): void;
  /** Restore cursor or selection, clamped to document length, without moving focus. */
  place(selection: EditorSelection): void;
  focus(): void;
  /** Route app menu search (Cmd+F, Cmd+G, Shift+Cmd+G) to editor search. */
  find(action: 'open' | 'next' | 'previous'): void;
  /** Document change count used for the screen command buffer revision. */
  rev(): number;
  /**
   * For screen search commands, set the query, open search and navigate (close dismisses it). Cap matches at 1000 (capped).
   * index is the one-based selection rank (0 for no matches, null if capped and missing). Return 'invalid' for bad queries. Leave focus unchanged.
   */
  search(query: { query: string; caseSensitive?: boolean; regexp?: boolean; wholeWord?: boolean } | null, direction: 'next' | 'previous' | 'close'): { matches: number; index: number | null; capped: boolean } | 'invalid';
  /** Whether search is open and the current query. */
  searchState(): { open: boolean; query: string };
  destroy(): void;
}

export interface CodeViewApi {
  merge(options: MergeOptions): MergeHandle;
  editor(options: EditorOptions): EditorHandle;
}
