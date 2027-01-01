import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Session } from '../shared/contracts';
import { detachWritePlaces } from './delegation-write';
import { removeSessionDownloads, removeSessionEvidence } from './browser-tools';
import { removeNoFolder } from './no-folder';
import { delegationsOf } from './live-copies';

/** A deletion taken back this quickly keeps its browser tabs. */
const CLOSE_AFTER_MS = 14_000;

/** Narrow service dependencies for deleted conversation cleanup without importing service.ts. */
export interface SessionRemovalCleanupDeps {
  /** Is the conversation currently in memory? Skip cleanup if restored. */
  hasSession(sessionId: string): boolean;
  /** Every conversation whose output files must stay: live ones and those in the trash. */
  sessions(): Iterable<Session>;
  /** Read the app data directory on every call. */
  directory(): string;
  /** Command delegation output folder name under the data directory. */
  outputFolder: string;
  releaseChildren(ids: ReadonlySet<string>): void;
  wakeFolderWaiters(): void;
  forgetBrowser(sessionIds: string[]): void;
  purgeSessionMemory(sessionId: string): void;
}

export interface SessionRemovalCleanup {
  /** The conversation went to the trash: close what is open for it. Its records and files stay. */
  schedule(ids: string[]): void;
  cancel(sessionId: string): void;
  /** The conversation was deleted for good and that is certain to last: delete what belonged to it. */
  finish(session: Session): Promise<void>;
  referenced(path: string): boolean;
}

export function createSessionRemovalCleanup(deps: SessionRemovalCleanupDeps): SessionRemovalCleanup {
  const waiting = new Map<string, ReturnType<typeof setTimeout>>();

  function referenced(path: string): boolean {
    for (const session of deps.sessions()) if (delegationsOf(session)?.some(item => item.outputFile === path)) return true;
    return false;
  }

  async function finish(session: Session): Promise<void> {
    const { id } = session;
    const directory = deps.directory();
    cancel(id);
    deps.releaseChildren(new Set([id]));
    deps.forgetBrowser([id]);
    deps.purgeSessionMemory(id);
    detachWritePlaces(directory, structuredClone({ delegations: session.delegations }));
    const folder = join(directory, deps.outputFolder);
    const outputs = (session.delegations ?? []).flatMap(item => item.outputFile && dirname(item.outputFile) === folder && !referenced(item.outputFile) ? [item.outputFile] : []);
    await Promise.allSettled([
      ...outputs.map(path => rm(path, { force: true })),
      removeSessionEvidence(directory, id),
      removeSessionDownloads(directory, id),
      // For folderless conversations also remove only their own neutral folder directly under the root.
      removeNoFolder(directory, id),
    ]);
  }

  function cancel(sessionId: string): void { waiting.delete(sessionId); }

  function schedule(ids: string[]): void {
    for (const id of ids) cancel(id);
    // Use one timer per batch. cancel only removes the restored conversation from it.
    const timer = setTimeout(() => {
      const gone = ids.filter(id => waiting.get(id) === timer && !deps.hasSession(id));
      for (const id of ids) if (waiting.get(id) === timer) waiting.delete(id);
      if (!gone.length) return;
      deps.forgetBrowser(gone);
      deps.wakeFolderWaiters();
    }, CLOSE_AFTER_MS);
    timer.unref?.();
    for (const id of ids) waiting.set(id, timer);
  }

  return { schedule, cancel, finish, referenced };
}
