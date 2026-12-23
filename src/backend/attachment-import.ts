// Import file paths as staged chat attachments. deps supplies the required functions without importing the service.
import { isAbsolute } from 'node:path';
import { WireError, wire } from '../shared/i18n/wire';
import type { Attachment, AttachmentScene, Session, Snapshot } from '../shared/contracts';
import { uploadedAttachment } from './attachment-pick';
import { PATH_MAX } from './input-limits';
import { appendPendingAttachments } from './pending-attachments';
import { identifier } from './requests/common';
import { ATTACH_LIMIT_TEXT, ATTACH_LIMIT_WIRE, ATTACHMENTS_PER_REQUEST } from './session-run';

export interface AttachmentImportDeps {
  session(sessionId: string): Session | undefined;
  requireFileMutation(session: Session): void;
  /** Mark the chat as preparing during import. Always call the returned release function. */
  prepare(sessionId: string): () => void;
  /** Copy files into this chat's attachment storage in paths order. */
  copy(sessionId: string, paths: string[], names?: readonly string[]): Promise<Attachment[]>;
  /** After copying, recheck whether the import can commit. Throw if it cannot. */
  assertStillWritable(session: Session): void;
  commit(sessionId: string, build: (current: Session) => Attachment[]): Session;
  startReads(session: Session, files: Attachment[]): void;
  snapshot(sessionId: string): Snapshot;
}

/** UI state and attachment IDs committed by this call in paths order. */
export interface ImportedAttachments { snapshot: Snapshot; attachmentIds: string[] }

export async function importAttachmentFiles(deps: AttachmentImportDeps, sessionId: unknown, paths: unknown, uploadId?: unknown, names?: readonly string[], scenes?: readonly (AttachmentScene | undefined)[]): Promise<ImportedAttachments> {
  if (typeof sessionId !== 'string' || !identifier.test(sessionId) || !Array.isArray(paths)
    || !paths.length || paths.length > ATTACHMENTS_PER_REQUEST || !paths.every(path => typeof path === 'string' && isAbsolute(path) && path.length <= PATH_MAX)) {
    throw new WireError(wire('wireExtra.session.attachPick', { limit: ATTACHMENTS_PER_REQUEST }), `첨부할 파일 선택을 확인해 줘. ${ATTACH_LIMIT_TEXT}`);
  }
  if (uploadId !== undefined && (typeof uploadId !== 'string' || !identifier.test(uploadId) || paths.length !== 1)) throw new WireError(wire('wireRequests.service.uploadIdInvalid'), '올린 파일 번호가 올바르지 않아.');
  const upload = typeof uploadId === 'string' ? uploadId.toLowerCase() : undefined;
  const session = deps.session(sessionId);
  if (!session) throw new WireError(wire('wireRequests.service.attachSessionMissing'), '첨부할 대화를 찾을 수 없어.');
  // Finalize remote uploads once. Return current state if this chat already has an attachment for the upload ID.
  const existing = upload ? uploadedAttachment(session, upload) : undefined;
  if (existing) return { snapshot: deps.snapshot(session.id), attachmentIds: [existing.id] };
  deps.requireFileMutation(session);
  if ((session.pendingAttachments?.length ?? 0) + paths.length > ATTACHMENTS_PER_REQUEST) throw new WireError(ATTACH_LIMIT_WIRE, ATTACH_LIMIT_TEXT);
  const done = deps.prepare(session.id);
  try {
    const files = await deps.copy(session.id, paths as string[], names);
    deps.assertStillWritable(session);
    // Save the upload ID with the attachment so retries can find it if the remote gateway exits mid-commit.
    if (upload) for (const file of files) file.uploadId = upload;
    scenes?.forEach((scene, index) => { if (scene && files[index]) files[index].scene = scene; }); // Video scene files follow paths order.
    const next = deps.commit(session.id, appendPendingAttachments(files));
    deps.startReads(next, files);
    return { snapshot: deps.snapshot(next.id), attachmentIds: files.map(file => file.id) };
  } finally { done(); }
}
