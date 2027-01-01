// Find attachments in this chat eligible for browser_upload.
// Use only chat history and the attachment resolver. Match the fileTarget scope in service.ts across staged files,
// queued sends, all requests and follow-ups. Resolve and hash only records matching requested paths.
import type { Attachment, Session } from '../shared/contracts';
import type { UploadAttachmentFinder } from './browser-upload';
import { recordPath, samePath } from './path-compare';
import { queueOf } from './live-copies';

/** Limit paths per lookup, including the requested and real paths of an upload. */
const FIND_LIMIT = 10;

/** Count each attachment ID once across staged files, the queue, requests and follow-ups. */
function allAttachments(session: Pick<Session, 'pendingAttachments' | 'queue' | 'turns'>): Attachment[] {
  const pool = [
    ...(session.pendingAttachments ?? []),
    ...(queueOf(session) ?? []).flatMap(item => item.attachments ?? []),
    ...session.turns.flatMap(turn => [...(turn.attachments ?? []), ...(turn.steers ?? []).flatMap(steer => steer.attachments ?? [])]),
  ];
  const seen = new Set<string>();
  return pool.filter(item => !seen.has(item.id) && seen.add(item.id));
}

/**
 * Build a lookup that resolves only records matching up to 10 requested paths. Leave all other attachments untouched.
 * resolve binds FileAccess.resolve to the working root and chat ID. Failed resolutions have a null real field.
 */
export function createUploadAttachmentFinder(session: Pick<Session, 'pendingAttachments' | 'queue' | 'turns'>, resolve: (attachment: Attachment) => Promise<string>, home: string | undefined): UploadAttachmentFinder {
  return async paths => {
    const wanted = paths.slice(0, FIND_LIMIT);
    const matched = allAttachments(session).filter(item => {
      if (typeof item.path !== 'string') return false;
      const at = recordPath(item, home);
      return wanted.some(path => samePath(at, path));
    });
    return Promise.all(matched.map(async record => ({ record, real: await resolve(record).catch(() => null) })));
  };
}
