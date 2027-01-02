// Select attachments to send and look them up by upload ID.
// Pass only the required values from the service.
import type { Attachment, Session } from '../shared/contracts';
import { WireError, wire } from '../shared/i18n/wire';
import { identifier } from './requests/common';
import { queueOf } from './live-copies';

/**
 * Return copies from shared when the request has attachments linked into the destination store by a multi-chat send.
 * Only fall back to selecting staged attachments by ID in this chat if no shared map exists.
 */
export function selectedAttachments(session: Session, ids: string[] = [], requestId?: string, shared?: ReadonlyMap<string, Attachment[]>): Attachment[] {
  const linked = requestId === undefined ? undefined : shared?.get(requestId);
  if (linked) return structuredClone(linked);
  return ids.map(id => {
    const file = session.pendingAttachments?.find(file => file.id === id);
    if (!file) throw new WireError(wire('wireRequests.service.stagedAttachMissing'), '이 대화의 대기 첨부를 찾을 수 없어. 전송하지 않았어.');
    return structuredClone(file);
  });
}

/** Search staged attachments, pending requests and sent requests for a matching remote upload ID. */
export function uploadedAttachment(session: Session, upload: string): Attachment | undefined {
  return [...(session.pendingAttachments ?? []), ...(queueOf(session) ?? []).flatMap(item => item.attachments ?? []), ...session.turns.flatMap(turn => turn.attachments ?? [])]
    .find(item => item.uploadId === upload);
}

/** VISIBILITY_PROBE_UPLOAD in src/desktop/remote-pc.ts uses the zero UUID. Real uploads never do, so check chat existence without scanning turns. */
const VISIBILITY_PROBE_UPLOAD = '00000000-0000-0000-0000-000000000000';

/** For remote finalization in the main process, find an attachment ID by upload ID across the chat. Return null for a missing chat. */
export function findUpload(sessions: ReadonlyMap<string, Session>, sessionId: unknown, uploadId: unknown): { attachmentId: string | null } | null {
  if (typeof sessionId !== 'string' || !identifier.test(sessionId) || typeof uploadId !== 'string' || !identifier.test(uploadId)) throw new WireError(wire('wireRequests.service.uploadIdInvalid'), '올린 파일 번호가 올바르지 않아.');
  const session = sessions.get(sessionId);
  if (!session) return null;
  // Remote permissions, including temporary chat restrictions, were checked upstream. The probe only needs chat existence.
  if (uploadId === VISIBILITY_PROBE_UPLOAD) return { attachmentId: null };
  return { attachmentId: uploadedAttachment(session, uploadId.toLowerCase())?.id ?? null };
}
