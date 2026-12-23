import type { Note, NoteChange } from '../../shared/contracts';
import { NOTE_CHANNELS } from '../../shared/requests/notes';
import type { Origin } from '../request-gate';
import type { RemoteChannel } from './common';

export interface NoteChannelDeps {
  callRemote(request: unknown, origin: Origin): Promise<unknown>;
  /** Called before saving or deleting. Throws during shutdown. */
  beforeChange?(): void;
  /** AI edits set notifyAll to include the originating connection or window. Otherwise exclude the sender. */
  publish(origin: Origin, change: NoteChange, notifyAll: boolean): void;
}

/** Named app action reads use view channels without the 'lair:' prefix and send no notifications. */
const READ_KINDS: ReadonlySet<string> = new Set(Object.entries(NOTE_CHANNELS).filter(([, access]) => access === 'view').map(([channel]) => channel.slice('lair:'.length)));

/** Shared save and delete logic for positional UI arguments and named app action requests. */
function noteActions(deps: NoteChannelDeps) {
  const save = async (origin: Origin, request: Record<string, unknown>, notifyAll: boolean): Promise<unknown> => {
    deps.beforeChange?.();
    // The backend checks argument shape and length. Pass LAIR_NOTE_CONFLICT: errors through unchanged for the UI to parse.
    const note = await deps.callRemote(request, origin) as Note;
    // The forAi summary omits the body but includes all notification fields.
    deps.publish(origin, { kind: 'saved', note: { id: note.id, title: note.title, createdAt: note.createdAt, updatedAt: note.updatedAt, revision: note.revision, size: note.size } }, notifyAll);
    return note;
  };
  const remove = async (origin: Origin, request: Record<string, unknown>, notifyAll: boolean): Promise<unknown> => {
    deps.beforeChange?.();
    const result = await deps.callRemote(request, origin);
    // Backend ID validation ensures this is a string.
    if (typeof request.id === 'string') deps.publish(origin, { kind: 'deleted', id: request.id }, notifyAll);
    return result;
  };
  return { save, remove };
}

/** After a successful save or deletion, notify all connections except the sender. */
export function createNoteChannels(deps: NoteChannelDeps): Record<'lair:note-save' | 'lair:note-delete', RemoteChannel> {
  const { save, remove } = noteActions(deps);
  return {
    'lair:note-save': { run: (origin, [id, body, revision]) => save(origin, { kind: 'note-save', id, body, expectedRevision: revision }, false) },
    'lair:note-delete': { run: (origin, [id]) => remove(origin, { kind: 'note-delete', id }, false) },
  };
}

/** Forward named app action reads directly to the backend. Saves and deletions use the same function as the UI. */
export function createNoteRequest(deps: NoteChannelDeps): (origin: Origin, request: Record<string, unknown>, notifyAll: boolean) => Promise<unknown> {
  const { save, remove } = noteActions(deps);
  return (origin, request, notifyAll) => {
    if (READ_KINDS.has(String(request.kind))) return deps.callRemote(request, origin);
    if (request.kind === 'note-save') return save(origin, request, notifyAll);
    if (request.kind === 'note-delete') return remove(origin, request, notifyAll);
    return Promise.reject(new Error(/* i18n-keep: App action result shown only to the model */ '메모 요청이 아닙니다.'));
  };
}
