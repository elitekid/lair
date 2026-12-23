import type { Origin } from '../host/request-gate';
import { createNoteChannels, createNoteRequest, type NoteChannelDeps } from '../host/remote-channels/notes';
import type { RemoteChannel } from '../host/remote-channels/common';
import type { NoteChange } from '../shared/contracts';
import type { IpcEventChannel } from '../shared/ipc-channels';
import type { IpcRegister } from './ipc-register';
import type { PageContext, WindowRegistry } from './targets/window-registry';

interface NotesDependencies {
  handle: IpcRegister['handle'];
  /** Call the backend from a local window origin. */
  callBackend(request: unknown): Promise<unknown>;
  /** Apply origin-specific remote flags and registry checks to backend calls. */
  callRemote(request: unknown, origin: Origin): Promise<unknown>;
  /** Check before saving or deleting and throw during shutdown. */
  beforeChange(): void;
  /** Resolve the IPC sender page from the registry, otherwise null. */
  fromSender: WindowRegistry['fromSender'];
  /** Send to 'local' pages other than except. */
  toLocal(channel: IpcEventChannel, args: unknown[], options?: { except?: PageContext }): unknown;
  /** Notify remote connections excluding exceptDeviceId when supplied. */
  sendAppEvent(channel: 'lair:notes-changed', change: NoteChange, exceptDeviceId?: string): void;
}

export interface NotesChannels {
  /** Save and delete handlers for the remote request table. */
  channels: Record<'lair:note-save' | 'lair:note-delete', RemoteChannel>;
  /** Named app action requests with notifyAll include all local windows and remote devices, including the sender. */
  request(origin: Origin, request: Record<string, unknown>, notifyAll: boolean): Promise<unknown>;
}

/**
 * After successful note saves or deletions, notify local windows and remote connections except the originator.
 * Notes are personal to the owner and independent of temporary chats.
 */
export function registerNotes(deps: NotesDependencies): NotesChannels {
  // Create a fresh origin per window request to carry the sender page through to notification.
  const pageOf = new WeakMap<Origin, PageContext>();
  const windowOrigin = (event: Parameters<WindowRegistry['fromSender']>[0]): Origin => {
    const origin: Origin = { kind: 'window' };
    const ctx = deps.fromSender(event);
    if (ctx) pageOf.set(origin, ctx);
    return origin;
  };
  const noteChanged: NoteChannelDeps['publish'] = (origin, change, notifyAll) => {
    // The sender renders its own result. Notify other windows on the same target, or all windows for remote origins or notifyAll.
    const from = !notifyAll && origin.kind === 'window' ? pageOf.get(origin) : undefined;
    deps.toLocal('lair:notes-changed', [change], from ? { except: from } : undefined);
    deps.sendAppEvent('lair:notes-changed', change, !notifyAll && origin.kind === 'remote' ? origin.deviceId : undefined);
  };
  const noteDeps: NoteChannelDeps = { callRemote: deps.callRemote, beforeChange: deps.beforeChange, publish: noteChanged };
  const channels = createNoteChannels(noteDeps);
  deps.handle('lair:notes-list', async () => deps.callBackend({ kind: 'notes-list' }));
  deps.handle('lair:note-read', async (_event, id: unknown) => deps.callBackend({ kind: 'note-read', id }));
  deps.handle('lair:notes-search', async (_event, query: unknown) => deps.callBackend({ kind: 'notes-search', query }));
  deps.handle('lair:note-save', async (event, id: unknown, body: unknown, expectedRevision: unknown) => channels['lair:note-save'].run(windowOrigin(event), [id, body, expectedRevision]));
  deps.handle('lair:note-delete', async (event, id: unknown) => channels['lair:note-delete'].run(windowOrigin(event), [id]));
  return { channels, request: createNoteRequest(noteDeps) };
}
