// Receipt dispatch logic extracted unchanged from service.ts.
import type { Attachment, QueuedRequest, Session } from '../shared/contracts';
import type { StoredReceipt } from './store';

export function receiptHasLegacyNullAttachmentSha(receipt: StoredReceipt): boolean {
  try {
    const payload = JSON.parse(receipt.canonicalPayload) as { attachments?: Array<{ sha256?: unknown }> };
    const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
    return attachments.some(entry => entry.sha256 === null);
  } catch { return false; }
}

export function findDispatchAttachment(session: Session, spec: { attachments: Attachment[]; fromQueue?: QueuedRequest[] }, id: string): Attachment | undefined {
  const fromBatch = spec.fromQueue?.flatMap(item => item.attachments ?? []).find(file => file.id === id);
  if (fromBatch) return fromBatch;
  const fromSpec = spec.attachments.find(file => file.id === id);
  if (fromSpec) return fromSpec;
  return session.pendingAttachments?.find(file => file.id === id);
}

export function dispatchAttachmentSource(session: Session, spec: { attachments: Attachment[]; fromQueue?: QueuedRequest[] }): Attachment[] {
  if (spec.fromQueue) {
    return [...new Map(spec.fromQueue.flatMap(item => item.attachments ?? []).map(file => [file.id, file])).values()];
  }
  return spec.attachments.length ? spec.attachments : (session.pendingAttachments ?? []);
}
