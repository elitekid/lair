// Pending attachment removal, video group removal and scene removal or restoration.
// attachmentClipHandlers takes only required callbacks through deps, avoiding service and runtime imports.
import { WireError, wire } from '../../shared/i18n/wire';
import type { Attachment, Session, Snapshot } from '../../shared/contracts';
import { EXCLUDED_SCENES_MAX } from '../../shared/session-run';
import type { ComposerAttachments } from '../pending-attachments';
import { ATTACH_LIMIT_TEXT, ATTACH_LIMIT_WIRE, ATTACHMENTS_PER_REQUEST } from '../session-run';
import type { AppRequestHandlers } from './types';

export interface AttachmentClipDeps {
  /** Reject storage errors and pending workspace restarts in handleRequestCore order because the table runs first. */
  refuseNewWork(): void;
  /** In-memory conversation by ID, or undefined. */
  session(sessionId: string): Session | undefined;
  /** Reject attachment changes during shutdown, storage errors, file preparation or locking. */
  requireFileMutation(session: Session): void;
  /** Save pending attachments and return the updated conversation. */
  commitPending(sessionId: string, build: (current: Session) => Attachment[]): Session;
  /** Save pending attachments and excluded scenes together and return the updated conversation. */
  commitComposer(sessionId: string, build: (current: Session) => ComposerAttachments): Session;
  /** Current service snapshot. */
  snapshot(sessionId?: string): Snapshot;
}

/** Restore scenes chronologically in milliseconds among siblings, after ties. Append if no siblings remain. */
function insertScene(pending: readonly Attachment[], file: Attachment): Attachment[] {
  const clipId = file.scene?.clipId;
  const ms = file.scene?.ms ?? 0;
  let at = pending.length;
  let lastSibling = -1;
  for (let index = 0; index < pending.length; index += 1) {
    const scene = pending[index].scene;
    if (!clipId || !scene || scene.clipId !== clipId) continue;
    if (scene.ms > ms) return [...pending.slice(0, index), file, ...pending.slice(index)];
    lastSibling = index;
  }
  if (lastSibling >= 0) at = lastSibling + 1;
  return [...pending.slice(0, at), file, ...pending.slice(at)];
}

export function createAttachmentClipRequests(deps: AttachmentClipDeps) {
  /** All three requests share refuseNewWork, conversation lookup and requireFileMutation. */
  function open(sessionId: string): Session {
    deps.refuseNewWork();
    const session = deps.session(sessionId);
    if (!session) throw new WireError(wire('wireDoor.refuse.sessionNotFound'), '대화를 찾을 수 없어.');
    deps.requireFileMutation(session);
    return session;
  }

  return {
    /** Remove one pending attachment. */
    removeAttachment(sessionId: string, attachmentId: string): Snapshot {
      const session = open(sessionId);
      const next = deps.commitPending(session.id, current => (current.pendingAttachments ?? []).filter(file => file.id !== attachmentId));
      return deps.snapshot(next.id);
    },

    /** Remove a video group from both lists in one write. For intake retries, return unchanged if absent. Keep files. */
    removeClip(sessionId: string, clipId: string): Snapshot {
      const session = open(sessionId);
      const inClip = (file: Attachment) => file.scene?.clipId === clipId;
      if (!(session.pendingAttachments ?? []).some(inClip) && !(session.excludedScenes ?? []).some(inClip)) return deps.snapshot(session.id);
      const next = deps.commitComposer(session.id, current => ({
        pending: (current.pendingAttachments ?? []).filter(file => !inClip(file)),
        excluded: (current.excludedScenes ?? []).filter(file => !inClip(file)),
      }));
      return deps.snapshot(next.id);
    },

    /** Move a scene between lists without deleting files. If absent or already there, return unchanged before checking limits. */
    setScene(sessionId: string, attachmentId: string, included: boolean): Snapshot {
      const session = open(sessionId);
      const pending = session.pendingAttachments ?? [];
      const excluded = session.excludedScenes ?? [];
      if (!included) {
        const file = pending.find(item => item.id === attachmentId);
        if (!file?.scene) return deps.snapshot(session.id);
        if (excluded.length >= EXCLUDED_SCENES_MAX) throw new WireError(wire('wireRequests.service.excludedScenesFull'), '더 뺄 수 없어. 쌓인 영상 첨부를 지운 뒤 다시 해 줘.');
        const next = deps.commitComposer(session.id, current => ({
          pending: (current.pendingAttachments ?? []).filter(item => item.id !== attachmentId),
          excluded: [...(current.excludedScenes ?? []), file],
        }));
        return deps.snapshot(next.id);
      }
      const file = excluded.find(item => item.id === attachmentId);
      if (!file) return deps.snapshot(session.id);
      if (pending.length >= ATTACHMENTS_PER_REQUEST) throw new WireError(ATTACH_LIMIT_WIRE, ATTACH_LIMIT_TEXT);
      const next = deps.commitComposer(session.id, current => ({
        pending: insertScene(current.pendingAttachments ?? [], file),
        excluded: (current.excludedScenes ?? []).filter(item => item.id !== attachmentId),
      }));
      return deps.snapshot(next.id);
    },
  };
}

export type AttachmentClipRequests = ReturnType<typeof createAttachmentClipRequests>;

/** Request kinds matching attachmentClipHandlers entries. */
export type AttachmentClipKind = 'remove-attachment' | 'attachment-clip-remove' | 'attachment-scene-set';

export function attachmentClipHandlers(a: AttachmentClipRequests): AppRequestHandlers<AttachmentClipKind> {
  return {
    'remove-attachment': request => a.removeAttachment(request.sessionId, request.attachmentId),
    'attachment-clip-remove': request => a.removeClip(request.sessionId, request.clipId),
    'attachment-scene-set': request => a.setScene(request.sessionId, request.attachmentId, request.included),
  };
}
