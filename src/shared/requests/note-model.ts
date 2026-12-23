/**
 * User notes are independent of conversations. List titles only and load content on open.
 * As with drafts, revision detects concurrent window or web edits on save. Conflicts raise 'LAIR_NOTE_CONFLICT:' + JSON(Note).
 */
export const NOTE_MAX_CHARS = 50_000;
export interface NoteSummary { id: string; title: string; createdAt: number; updatedAt: number; revision: number; size: number }
export interface Note extends NoteSummary { body: string }
export interface NoteSearchHit { id: string; title: string; snippet: string; updatedAt: number }
/** Partial event sent to other windows and web clients after saving or deleting, excluding the originating connection. */
export type NoteChange = { kind: 'saved'; note: NoteSummary } | { kind: 'deleted'; id: string };
