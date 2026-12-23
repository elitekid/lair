// Persist changes to pending composer attachments in the session header and update the in-memory session.
// Receive only required functions through deps without importing the service.
import { WireError, wire } from '../shared/i18n/wire';
import type { Attachment, Session } from '../shared/contracts';
import { ATTACH_LIMIT_TEXT, ATTACH_LIMIT_WIRE, ATTACHMENTS_PER_REQUEST } from './session-run';

export interface PendingAttachmentDeps {
  /** In-memory session by ID, or undefined if missing. */
  session(sessionId: string): Session | undefined;
  /** Save only the session header. Throw on failure. */
  saveHead(session: Session): void;
  /** Does this session have an active run? */
  active(sessionId: string): boolean;
  /** Replace the in-memory session object. */
  setSession(session: Session): void;
  /** Notify listeners of changes. */
  changed(): void;
  /** Inside an AI app action call? If so, mark newly pending attachments with origin 'ai'. */
  aiCall(): boolean;
}

/** Composer fields for pending attachments and removed video scenes kept for undo. */
export interface ComposerAttachments { pending: Attachment[]; excluded: Attachment[] }

/**
 * Save pending attachments and removed scenes together. Read the current session here so callers after await clone and save fresh state. Preserve the existing missing-session error.
 * build computes both new arrays from a copy. Skip saving if it throws. Omit empty removal lists to preserve the stored shape. Never await during writes.
 */
export function commitComposerAttachments(deps: PendingAttachmentDeps, sessionId: string, build: (current: Session) => ComposerAttachments): Session {
  const current = deps.session(sessionId);
  if (!current) throw new WireError(wire('wireRequests.service.attachSessionMissing'), '첨부할 대화를 찾을 수 없어.');
  const next = { ...current };
  const built = build(next);
  // Tag only attachments newly added inside AI calls (IDs absent from the previous pending list). Leave existing objects untouched.
  const known = new Set((current.pendingAttachments ?? []).map(file => file.id));
  next.pendingAttachments = deps.aiCall() ? built.pending.map(file => (known.has(file.id) || file.origin ? file : { ...file, origin: 'ai' as const })) : built.pending;
  if (built.excluded.length) next.excludedScenes = built.excluded;
  else delete next.excludedScenes;
  deps.saveHead(next);
  // Update both fields in place on objects held by active runs so completion saves cannot overwrite new attachments.
  if (deps.active(sessionId)) {
    current.pendingAttachments = next.pendingAttachments;
    if (next.excludedScenes) current.excludedScenes = next.excludedScenes;
    else delete current.excludedScenes;
    deps.changed();
    return current;
  }
  deps.setSession(next);
  deps.changed();
  return next;
}

/** Save pending attachments alone, preserving removed scenes (single-field form of commitComposerAttachments). */
export function commitPendingAttachments(deps: PendingAttachmentDeps, sessionId: string, build: (current: Session) => Attachment[]): Session {
  return commitComposerAttachments(deps, sessionId, current => ({ pending: build(current), excluded: current.excludedScenes ?? [] }));
}

/**
 * After accepting a user send, drop removed scenes without pending siblings sharing clipId. Called in one place. Skip saving if unchanged.
 * Cleanup follows acceptance, so suppress save failures. Users can remove leftover 0/N scene chips.
 */
export function pruneExcludedScenes(deps: PendingAttachmentDeps, sessionId: string): void {
  const session = deps.session(sessionId);
  if (!session?.excludedScenes?.length) return;
  const alive = new Set((session.pendingAttachments ?? []).flatMap(file => (file.scene ? [file.scene.clipId] : [])));
  const kept = session.excludedScenes.filter(file => file.scene && alive.has(file.scene.clipId));
  if (kept.length === session.excludedScenes.length) return;
  try {
    commitComposerAttachments(deps, sessionId, current => ({ pending: current.pendingAttachments ?? [], excluded: kept }));
  } catch { /* Cleanup failure leaves acceptance intact. Retry on the next send. */ }
}

/** Pass this builder to commitPendingAttachments to append files. Throw if the resulting list exceeds the per-request limit. */
export const appendPendingAttachments = (files: readonly Attachment[]) => (current: Session): Attachment[] => {
  if ((current.pendingAttachments?.length ?? 0) + files.length > ATTACHMENTS_PER_REQUEST) throw new WireError(ATTACH_LIMIT_WIRE, ATTACH_LIMIT_TEXT);
  return [...(current.pendingAttachments ?? []), ...files];
};
