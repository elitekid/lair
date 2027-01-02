// Notes skip changed() like drafts.
// Inject only required handler dependencies.
import { isAbsolute } from 'node:path';
import type { FileExport, Note } from '../../shared/contracts';
import { wire, WireError } from '../../shared/i18n/wire';
import { SAVE_REFUSED } from '../save-commit';
import type { SessionStore } from '../store';
import type { DomainHandlers, DomainRequest } from './types';

export interface NoteRequestDeps {
  store: Pick<SessionStore, 'readNote' | 'noteRequest'>;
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

  return {
    request(request: DomainRequest): unknown {
      if (request.kind === 'note-save' && deps.closing()) throw new WireError(wire('wireWork.note.saveClosing'));
      if (request.kind === 'note-delete' && deps.closing()) throw new WireError(wire('wireWork.note.deleteClosing'));
      return deps.store.noteRequest(request);
    },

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
    'notes-list': notes.request,
    'note-read': notes.request,
    'note-save': notes.request,
    'note-delete': notes.request,
    'notes-search': notes.request,
    'note-export-info': request => notes.noteExportInfo(request.id),
    'export-note': request => notes.exportNote(request.id, request.destination, request.saveTarget),
  };
}
