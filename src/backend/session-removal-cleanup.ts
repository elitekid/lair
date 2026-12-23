import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Session } from '../shared/contracts';
import { removeSessionDownloads, removeSessionEvidence } from './browser-tools';
import { removeNoFolder } from './no-folder';

/** Extra delay after the 12-second undo window to avoid overlapping restoration. */
const GRACE_MS = 2000;

/** Narrow service dependencies for deleted conversation cleanup without importing service.ts. */
export interface SessionRemovalCleanupDeps {
  /** Is the conversation currently in memory? Skip cleanup if restored. */
  hasSession(sessionId: string): boolean;
  /** Scan all in-memory conversations for records referencing output files. */
  sessions(): Iterable<Session>;
  /** Restore slot or null when empty. */
  undoable(): { session: Session; until: number } | null;
  /** Read the app data directory on every call. */
  directory(): string;
  /** Command delegation output folder name under the data directory. */
  outputFolder: string;
  /** Undo window in milliseconds. */
  undoDeleteMs: number;
  releaseChildren(ids: ReadonlySet<string>): void;
  wakeFolderWaiters(): void;
  forgetBrowser(sessionIds: string[]): void;
  removeDelegationTexts(sessionId: string): void;
  purgeSessionMemory(sessionId: string): void;
}

export interface SessionRemovalCleanup {
  schedule(removed: Map<string, string[]>): void;
  cancel(sessionId: string): void;
  finish(sessionId: string, files: string[]): void;
  referenced(path: string): boolean;
  /** Whether a conversation deletion can still be undone (unexpired slot). Used for snapshot sessionsComplete in runtime.ts. */
  undoPending(): boolean;
}

/** Manage deleted conversation cleanup including delayed output deletion. As before, unref timers without separately clearing them on app close. */
export function createSessionRemovalCleanup(deps: SessionRemovalCleanupDeps): SessionRemovalCleanup {
  const rounds = new Map<string, { timer: ReturnType<typeof setTimeout>; removed: Map<string, string[]> }>();

  /** Preserve output files referenced by remaining conversations or unexpired undo records. */
  function excludeReferences(files: Set<string>): void {
    if (!files.size) return;
    const exclude = (session: Session) => {
      for (const item of session.delegations ?? []) if (item.outputFile) files.delete(item.outputFile);
    };
    const slot = deps.undoable();
    if (slot && Date.now() < slot.until) exclude(slot.session);
    for (const session of deps.sessions()) {
      if (!files.size) break;
      exclude(session);
    }
  }

  function referenced(path: string): boolean {
    const files = new Set([path]);
    excludeReferences(files);
    return !files.size;
  }

  /** Clean up children, browser, memories, delegation text, captures and outputs after undo expiry or import rollback. */
  function finish(sessionId: string, files: string[]): void {
    finishAll(new Map([[sessionId, files]]));
  }

  function finishAll(removed: Map<string, string[]>): void {
    if (!removed.size) return;
    deps.releaseChildren(new Set(removed.keys()));
    deps.forgetBrowser([...removed.keys()]);
    deps.wakeFolderWaiters();
    const candidates = new Set<string>();
    const folder = join(deps.directory(), deps.outputFolder);
    for (const [id, files] of removed) {
      finishFiles(id);
      for (const path of files) if (dirname(path) === folder) candidates.add(path);
    }
    excludeReferences(candidates);
    for (const path of candidates) void rm(path, { force: true }).catch(() => undefined);
  }

  function finishFiles(sessionId: string): void {
    try { deps.removeDelegationTexts(sessionId); } catch { /* Remove remaining rows at next startup. */ }
    deps.purgeSessionMemory(sessionId);
    // Remove browser capture evidence at the same time.
    void removeSessionEvidence(deps.directory(), sessionId).catch(() => undefined);
    void removeSessionDownloads(deps.directory(), sessionId).catch(() => undefined);
    // For folderless conversations also remove only their own neutral folder directly under the root. Silently skip missing folders.
    void removeNoFolder(deps.directory(), sessionId).catch(() => undefined);
  }

  function cancel(sessionId: string): void {
    const round = rounds.get(sessionId);
    if (!round) return;
    round.removed.delete(sessionId);
    if (!round.removed.size) clearTimeout(round.timer);
    rounds.delete(sessionId);
  }

  /** Delete command delegation outputs only inside the app output folder if the conversation remains absent after 12 seconds. Sweep failures at next startup. */
  function schedule(removed: Map<string, string[]>): void {
    for (const id of removed.keys()) cancel(id);
    // Use one timer per batch. cancel removes restored or re-deleted IDs from earlier batches.
    const timer = setTimeout(() => {
      for (const id of removed.keys()) {
        rounds.delete(id);
        if (deps.hasSession(id)) removed.delete(id);
      }
      finishAll(removed);
    }, deps.undoDeleteMs + GRACE_MS);
    timer.unref?.();
    const round = { timer, removed };
    for (const id of removed.keys()) rounds.set(id, round);
  }

  const undoPending = (): boolean => { const slot = deps.undoable(); return slot !== null && Date.now() <= slot.until; };

  return { schedule, cancel, finish, referenced, undoPending };
}
