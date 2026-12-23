// Keep notes.<kind> AI argument types outside the remote fingerprint channel table in ./notes.ts. Boards use ./board-actions.ts.
import type { NOTE_CHANNELS } from './notes';

/**
 * AI notes.<kind> arguments use the backend request kind, derived by stripping 'lair:' from the channel.
 * scripts/build-app-actions.mjs uses doc comments for model descriptions. Main adds forAi outside model input.
 */
export type NoteAppAction =
  /** List notes by most recent edit with titles and character counts but no bodies. Pass nextOffset as offset to continue. */
  | { kind: 'notes-list';
      /** Item position. Use nextOffset unchanged. */
      offset?: number; forAi?: true }
  /** Read one note. For long bodies, pass nextOffset as offset to continue. */
  | { kind: 'note-read'; id: string;
      /** UTF-16 body offset. Use nextOffset unchanged. */
      offset?: number; forAi?: true }
  /** Search titles and bodies case-insensitively. Pass nextOffset as offset to continue. */
  | { kind: 'notes-search'; query: string;
      /** Item position. Use nextOffset unchanged. */
      offset?: number; forAi?: true }
  /** Save the full note body. Set expectedRevision to the revision read earlier. A mismatch raises a conflict. */
  | { kind: 'note-save'; id: string | null; body: string;
      /** Use 0 for a new note or the exact revision from note-read. A mismatch raises a conflict including the current revision. */
      expectedRevision: number; forAi?: true }
  /** Irreversibly delete a note. */
  | { kind: 'note-delete'; id: string };

// tsc requires the channel table and union to match exactly.
type NoteChannelOfAction = `lair:${NoteAppAction['kind']}`;
export type NoteActionMissing = Exclude<keyof typeof NOTE_CHANNELS, NoteChannelOfAction>;
export type NoteActionExtra = Exclude<NoteChannelOfAction, keyof typeof NOTE_CHANNELS>;
export type NoteActionChecked = [NoteActionMissing, NoteActionExtra] extends [never, never] ? true : { missing: NoteActionMissing; extra: NoteActionExtra };
type NoteActionMustBeTrue<T extends true> = T;
export type NoteActionAssert = NoteActionMustBeTrue<NoteActionChecked>;
