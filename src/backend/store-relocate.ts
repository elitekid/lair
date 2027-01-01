import { mapDelegationPath } from './delegation-state';
import type { Project, QueuedRequest, Session, SessionFolder, WorktreeRecord } from '../shared/contracts';
import type { PathMap } from './project-relocate/map';
import { queueOf } from './live-copies';

/** The service supplies independent copies with old paths mapped to new ones. Update original in-memory objects only after the transaction succeeds. */
export interface RelocateRowsInput {
  projectId: string;
  from: string;
  to: string;
  map: PathMap;
  /** Copies of changed session headers. The store filters temporary and deleted sessions. SQL updates turn, delegation and compaction rows only for supplied sessions, so include worktree sessions even with unchanged headers. */
  sessions: Session[];
  queues: Map<string, QueuedRequest[]>;
  folders: SessionFolder[];
  worktrees: WorktreeRecord[];
  project: Project;
  /** New ruleTargets object with remapped keys. Leave app settings untouched if omitted. */
  settingsRuleTargets?: Record<string, unknown>;
}

type Json = Record<string, unknown>;

const object = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Remap a string field and return true if changed. */
function mapText(owner: Json, key: string, map: PathMap): boolean {
  const value = owner[key];
  if (typeof value !== 'string') return false;
  const next = map(value);
  if (next === value) return false;
  owner[key] = next;
  return true;
}

/** Remap paths in lists with mode fields such as attachments and restart documents. Leave app data copies (mode 'copy') untouched. */
function mapPathItems(list: unknown, map: PathMap): boolean {
  if (!Array.isArray(list)) return false;
  let changed = false;
  for (const item of list) if (object(item) && item.mode !== 'copy' && mapText(item, 'path', map)) changed = true;
  return changed;
}

/**
 * In turn skeleton JSON update only current references for reopening, restoring and restarting: checkpoint.key and dir, non-copy attachment paths, resultFiles paths and non-copy restartAsk.documents.
 * Mutate in place and return true if changed. Callers can reuse this for in-memory turns.
 */
export function mapTurnPaths(turn: object, map: PathMap): boolean {
  const value = turn as Json;
  let changed = false;
  if (object(value.checkpoint)) {
    if (mapText(value.checkpoint, 'key', map)) changed = true;
    if (mapText(value.checkpoint, 'dir', map)) changed = true;
  }
  if (mapPathItems(value.attachments, map)) changed = true;
  if (Array.isArray(value.resultFiles)) for (const file of value.resultFiles) if (object(file) && mapText(file, 'path', map)) changed = true;
  if (object(value.restartAsk) && mapPathItems(value.restartAsk.documents, map)) changed = true;
  return changed;
}

/** Update delegation write.root and write.attempts[].place.dir in place. Return true if changed. Preserve instructions and result text. */
export function mapDelegationPaths(item: object, map: PathMap): boolean {
  const write = (item as Json).write;
  if (!object(write)) return false;
  let changed = mapDelegationPath(write, 'root', map);
  if (Array.isArray(write.attempts)) for (const attempt of write.attempts) if (object(attempt) && object(attempt.place) && mapDelegationPath(attempt.place, 'dir', map)) changed = true;
  return changed;
}

/** Update non-copy restart.documents paths in context compaction records in place. Return true if changed. */
export function mapCompactionPaths(item: object, map: PathMap): boolean {
  const restart = (item as Json).restart;
  return object(restart) && mapPathItems(restart.documents, map);
}

/**
 * Shallow session header copy remapping projectPath, chatFolder.root and path, and non-copy pendingAttachments and queue attachments.
 * Share turns, delegations and compactions unchanged for separate in-memory updates by the caller. Centralize the copying rules here.
 */
export function mapSessionHead(session: Session, map: PathMap, queues?: RelocateRowsInput['queues']): Session {
  const copy: Session = { ...session, projectPath: map(session.projectPath) };
  if (session.chatFolder) {
    copy.chatFolder = { ...session.chatFolder, root: map(session.chatFolder.root), ...(session.chatFolder.path !== undefined ? { path: map(session.chatFolder.path) } : {}) };
  }
  const attachments = <T extends { mode: string; path: string }>(list: T[]): T[] => list.map(item => item.mode === 'copy' ? item : { ...item, path: map(item.path) });
  if (session.pendingAttachments) copy.pendingAttachments = attachments(session.pendingAttachments);
  if (session.excludedScenes) copy.excludedScenes = attachments(session.excludedScenes);
  const queue = queueOf(session);
  if (queue) {
    let moved = false;
    const next = queue.map(request => {
      if (!request.attachments) return request;
      const files = attachments(request.attachments);
      if (!files.some((file, i) => file.path !== request.attachments![i].path)) return request;
      moved = true;
      return { ...request, attachments: files };
    });
    if (moved) queues?.set(session.id, next);
  }
  return copy;
}

