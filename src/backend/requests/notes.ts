// Notes skip changed() like drafts.
// Inject only required handler dependencies.
import { isAbsolute } from 'node:path';
import type { FileExport, Note, NoteSearchHit, NoteSummary } from '../../shared/contracts';
import { wire, WireError } from '../../shared/i18n/wire';
import { redactProviderKeys } from '../provider-accounts';
import { SAVE_REFUSED } from '../save-commit';
import { shownNoteTitle, type SessionStore } from '../store';
import { alignOffset, clipChars, fitSlice, offsetOf, pageOf, type AiPage } from './ai-result';
import type { DomainHandlers } from './types';

/** store.saveNote error prefixes precede current note JSON for conflicts or a missing-note message. */
const NOTE_CONFLICT = 'LAIR_NOTE_CONFLICT:';
const NOTE_MISSING = 'LAIR_NOTE_MISSING:';
/** Candidate rows per AI notes-search page read. */
const AI_SEARCH_PROBE = 50;

export interface NoteRequestDeps {
  store: Pick<SessionStore, 'listNotes' | 'readNote' | 'saveNote' | 'deleteNote' | 'searchNotes'>;
  closing(): boolean;
  exporting(): boolean;
  setExporting(value: boolean): void;
  exportText(destination: string, text: string, saveTarget?: unknown): Promise<FileExport>;
}

export function createNoteRequests(deps: NoteRequestDeps) {
  function noteToExport(id: unknown, code?: string): Note {
    const note = typeof id === 'string' && id ? deps.store.readNote(id) : null;
    if (!note) throw new WireError(wire('wireWork.note.exportMissing'), undefined, code);
    return note;
  }

  function readNote(id: unknown): Note | null {
    if (typeof id !== 'string' || !id) throw new WireError(wire('wireWork.note.readInvalid'));
    return deps.store.readNote(id);
  }

  function saveNote(id: unknown, body: unknown, expectedRevision: unknown): Note {
    if (deps.closing()) throw new WireError(wire('wireWork.note.saveClosing'));
    if ((id !== null && (typeof id !== 'string' || !id)) || typeof body !== 'string'
      || typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new WireError(wire('wireWork.note.saveInvalid'));
    return deps.store.saveNote(id, body, expectedRevision);
  }

  function searchNotes(query: unknown): NoteSearchHit[] {
    return typeof query === 'string' ? deps.store.searchNotes(query) : [];
  }

  return {
    listNotes(): NoteSummary[] { return deps.store.listNotes(); },

    readNote,

    saveNote,

    // AI app actions require forAi. The functions above preserve UI result shapes.

    /** Page a single note from character offset within budget. Include nextOffset when more remains. */
    readNoteForAi(id: unknown, offset: unknown): Record<string, unknown> {
      const note = readNote(id);
      if (!note) throw new WireError(wire('wireWork.note.missing'), '메모를 찾을 수 없습니다. 다른 곳에서 지웠을 수 있습니다.');
      const from = offsetOf(offset);
      const total = note.body.length;
      // Back up one unit inside a surrogate pair and report the actual offset.
      const start = alignOffset(note.body, from);
      const head = { id: note.id, title: shownNoteTitle(note.title, note.body), revision: note.revision, updatedAt: note.updatedAt, size: note.size };
      const build = (body: string, end: number) => ({ ...head, offset: start, end, total, ...(end < total ? { nextOffset: end } : {}), body });
      const { body, end } = fitSlice(note.body, start, build);
      return build(body, end);
    },

    listNotesForAi(offset: unknown): AiPage<NoteSummary> {
      const page = pageOf(deps.store.listNotes(), offsetOf(offset), (item, chars) => ({ ...item, title: clipChars(item.title, chars) }));
      // Read bodies only for notes on this page to detect secret fragments in legacy titles.
      return { ...page, items: page.items.map(item => ({ ...item, title: shownNoteTitle(item.title, deps.store.readNote(item.id)?.body ?? '') })) };
    },

    /** Read from offset with one extra row to detect continuation without counting all rows. Report total only on the final page so the runtime can trim after masking. */
    searchNotesForAi(query: unknown, offset: unknown): Omit<AiPage<NoteSearchHit>, 'total'> & { total?: number } {
      const from = offsetOf(offset);
      const rows = typeof query === 'string' ? deps.store.searchNotes(query, from, AI_SEARCH_PROBE + 1, redactProviderKeys) : [];
      const { items } = pageOf(rows.slice(0, AI_SEARCH_PROBE), 0, (item, chars) => ({ ...item, snippet: clipChars(item.snippet, chars) }));
      // Omit unknown total for empty pages requested past the end.
      const known = items.length > 0 || from === 0;
      return { items, offset: from, ...(items.length < rows.length ? { nextOffset: from + items.length } : known ? { total: from + items.length } : {}) };
    },

    /** Return summaries without bodies. Shorten conflict and missing errors to include only the current revision. */
    saveNoteForAi(id: unknown, body: unknown, expectedRevision: unknown): Pick<Note, 'id' | 'title' | 'createdAt' | 'revision' | 'size' | 'updatedAt'> {
      try {
        const note = saveNote(id, body, expectedRevision);
        return { id: note.id, title: note.title, createdAt: note.createdAt, revision: note.revision, size: note.size, updatedAt: note.updatedAt };
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (message.startsWith(NOTE_CONFLICT)) {
          let revision: unknown;
          try { revision = (JSON.parse(message.slice(NOTE_CONFLICT.length)) as { revision?: unknown }).revision; } catch { revision = undefined; }
          throw typeof revision === 'number'
            ? new WireError(wire('wireWork.note.aiConflictRevision', { revision }), `메모가 다른 곳에서 바뀌었습니다. 지금 버전 ${revision} 입니다. notes.note-read 로 다시 읽고 그 버전으로 저장하세요.`)
            : new WireError(wire('wireWork.note.aiConflict'), '메모가 다른 곳에서 바뀌었습니다. notes.note-read 로 다시 읽고 그 버전으로 저장하세요.');
        }
        if (message.startsWith(NOTE_MISSING)) throw new WireError(wire('wireWork.note.missing'), '메모를 찾을 수 없습니다. 다른 곳에서 지웠을 수 있습니다.');
        throw error;
      }
    },

    deleteNote(id: unknown): void {
      if (deps.closing()) throw new WireError(wire('wireWork.note.deleteClosing'));
      if (typeof id !== 'string' || !id) throw new WireError(wire('wireWork.note.deleteInvalid'));
      deps.store.deleteNote(id);
    },

    searchNotes,

    /** Sanitize the title for the default save filename or use note-<date>.md when empty. */
    noteExportInfo(id: unknown): { name: string } {
      const note = noteToExport(id);
      const title = note.title.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '').trim();
      if (title) return { name: `${title}.md` };
      const today = new Date();
      const pad = (value: number) => String(value).padStart(2, '0');
      return { name: `note-${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}.md` };
    },

    /** Export the original body as Markdown. Serialize writes as for conversation exports. */
    async exportNote(id: unknown, destination: unknown, saveTarget?: unknown): Promise<FileExport> {
      if (deps.closing() || deps.exporting()) throw new WireError(wire('wireWork.save.exportLocked'), undefined, SAVE_REFUSED);
      const note = noteToExport(id, SAVE_REFUSED);
      if (typeof destination !== 'string' || !isAbsolute(destination) || destination.length > 32768 || destination.includes('\0')) {
        throw new WireError(wire('wireWork.export.targetAgain'), undefined, SAVE_REFUSED);
      }
      deps.setExporting(true);
      try { return await deps.exportText(destination, note.body, saveTarget); }
      finally { deps.setExporting(false); }
    },
  };
}

export type NoteRequests = ReturnType<typeof createNoteRequests>;

export type NoteKind = 'notes-list' | 'note-read' | 'note-save' | 'note-delete' | 'notes-search' | 'note-export-info' | 'export-note';

/**
 * Preserve runtime.ts handler order and return values. Return null after deletion.
 * Page or summarize only requests with forAi set to true. Preserve ordinary UI results.
 */
export function noteHandlers(notes: NoteRequests): DomainHandlers<NoteKind> {
  return {
    'notes-list': request => request.forAi === true ? notes.listNotesForAi(request.offset) : notes.listNotes(),
    'note-read': request => request.forAi === true ? notes.readNoteForAi(request.id, request.offset) : notes.readNote(request.id),
    'note-save': request => request.forAi === true
      ? notes.saveNoteForAi(request.id, request.body, request.expectedRevision)
      : notes.saveNote(request.id, request.body, request.expectedRevision),
    'note-delete': request => { notes.deleteNote(request.id); return null; },
    'notes-search': request => request.forAi === true ? notes.searchNotesForAi(request.query, request.offset) : notes.searchNotes(request.query),
    'note-export-info': request => notes.noteExportInfo(request.id),
    'export-note': request => notes.exportNote(request.id, request.destination, request.saveTarget),
  };
}
