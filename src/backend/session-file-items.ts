import { basename } from 'node:path';
import type { Session, SessionFileItem, Turn } from '../shared/contracts';
import { asyncReplyDisplay } from '../shared/async-reply';
import { fileItemKey } from './file-item-key';
import { queueOf } from './live-copies';

type Owner = Pick<Session, 'id' | 'title'>;

/** Assign each item a stable key. */
function keyed(items: SessionFileItem[]): SessionFileItem[] {
  for (const item of items) item.key = fileItemKey(item.sessionId, item.turnId ?? '', item.via ?? item.kind, item.steerId ?? item.queueId ?? '', item.attachmentId ?? item.path);
  return items;
}

/**
 * Attachments and results of one request, shared by file listings, per-session counts and the search index.
 * Include follow-up attachments and generated images. `at` is the position of the request.
 * Result and generated image paths for sessions continued on another device belong there. Never resolve them locally.
 */
export function turnFileItems(session: Owner, turn: Turn, at: number): SessionFileItem[] {
  const items: SessionFileItem[] = [];
  const base = { sessionId: session.id, sessionTitle: session.title };
  const prompt = asyncReplyDisplay(turn.prompt).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
  for (const file of turn.attachments ?? []) items.push({ ...base, turnId: turn.id, kind: 'attachment', attachmentId: file.id, name: file.name,
    path: file.path, mode: file.mode, size: file.size, createdAt: turn.createdAt, available: false, prompt });
  for (const steer of turn.steers ?? []) for (const file of steer.attachments ?? []) items.push({ ...base, turnId: turn.id, kind: 'attachment', via: 'steer',
    steerId: steer.id, attachmentId: file.id, name: file.name, path: file.path, mode: file.mode, size: file.size, createdAt: steer.createdAt, available: false, prompt });
  // Prefer checkpoint file lists over request change summaries. Classify only creations and edits.
  const changed: Array<{ path: string; kind: string }> = turn.checkpoint?.files ?? turn.changes ?? [];
  const results: SessionFileItem[] = [];
  for (const file of turn.resultFiles ?? []) {
    const kind = changed.find(change => change.path === file.path)?.kind;
    const item: SessionFileItem = { ...base, turnId: turn.id, kind: 'result', name: basename(file.path), path: file.path,
      resultSource: file.source, size: null, createdAt: turn.completedAt || turn.createdAt, available: false, prompt };
    if (kind === 'added' || kind === 'modified') item.change = kind;
    results.push(item);
  }
  // Include files detected only by checkpoints (e.g. shell edits) to match the result card's changed files. Exclude deletions.
  for (const file of turn.checkpoint?.files ?? []) {
    if (file.kind === 'deleted' || results.some(item => item.path === file.path)) continue;
    results.push({ ...base, turnId: turn.id, kind: 'result', name: basename(file.path), path: file.path, resultSource: 'changed',
      change: file.kind, size: null, createdAt: turn.completedAt || turn.createdAt, available: false, prompt });
  }
  // If a generated image also appears in the same request's results, keep one entry classified as a generated image.
  for (const image of turn.generated ?? []) {
    const same = results.find(item => item.path === image.path);
    if (same) same.via = 'generated';
    else results.push({ ...base, turnId: turn.id, kind: 'result', via: 'generated', name: basename(image.path), path: image.path,
      size: null, createdAt: image.at, available: false });
  }
  items.push(...results);
  // Add request ID, status, and time only to request items. Omit for queued requests and pending attachments.
  for (const item of items) { item.turnIndex = at + 1; item.turnStatus = turn.status; item.turnAt = turn.createdAt; }
  return keyed(items);
}

/** Attachments of queued requests and attachments waiting to be sent. They need no turns. */
export function waitingFileItems(session: Omit<Session, 'turns'>): SessionFileItem[] {
  const items: SessionFileItem[] = [];
  const base = { sessionId: session.id, sessionTitle: session.title };
  for (const queued of queueOf(session) ?? []) for (const file of queued.attachments ?? []) items.push({ ...base, kind: 'attachment', via: 'queue',
    queueId: queued.id, attachmentId: file.id, name: file.name, path: file.path, mode: file.mode, size: file.size, createdAt: queued.createdAt, available: false });
  for (const file of session.pendingAttachments ?? []) items.push({ ...base, kind: 'attachment', via: 'pending', attachmentId: file.id, name: file.name,
    path: file.path, mode: file.mode, size: file.size, createdAt: file.createdAt, available: false });
  return keyed(items);
}
