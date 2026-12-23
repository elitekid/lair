// Delete attachment copies that no conversation uses, from the unused files view.
import type { Session, UnusedCleanup } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { unusedFailure, type FileAccess } from './files';
import { copyKey, unusedTargets } from './inputs/session-files';
import type { createSessionFiles } from './session-file-list';
import type { KeptFiles, SessionStore } from './store';

export interface UnusedFileRemovalDeps {
  /** Throw while files must not be deleted. */
  refuse(): void;
  files: Pick<FileAccess, 'removeCopy'>;
  sessionFiles: Pick<ReturnType<typeof createSessionFiles>, 'usedCopies' | 'unreadable'>;
  sessions: ReadonlyMap<string, Session>;
  /** Copies of a conversation in the trash belong to it. */
  trashed(sessionId: string): boolean;
  kept: Map<string, KeptFiles>;
  preparing: ReadonlySet<string>;
  store: Pick<SessionStore, 'updateKept'>;
}

export function createUnusedFileRemoval(deps: UnusedFileRemovalDeps) {
  let cleaning = false;

  /**
   * Recheck session usage at deletion time for selected unused copies. Report results per file.
   * Remove only deleted portions from retained session records. Drop empty rows.
   */
  async function remove(value: unknown): Promise<UnusedCleanup> {
    deps.refuse();
    if (cleaning) throw new WireError(wire('wireWork.save.cleaningLocked'));
    const targets = unusedTargets(value);
    const used = deps.sessionFiles.usedCopies(targets.map(target => target.sessionId));
    // Restoring from the trash is blocked throughout cleanup so conversations cannot reappear during deletion.
    cleaning = true;
    const result: UnusedCleanup = { removed: 0, failed: [] };
    const gone = new Map<string, Set<string>>();
    try {
      for (const target of targets) {
        const keptFiles = [...deps.kept].find(([sessionId]) => sessionId.toLowerCase() === target.sessionId.toLowerCase());
        const record = keptFiles?.[1].files.find(file => file.id.toLowerCase() === target.attachmentId.toLowerCase());
        const name = record?.name ?? target.name;
        if (used.has(copyKey(target.sessionId, target.attachmentId)) || deps.trashed(target.sessionId) || deps.sessionFiles.unreadable(target.sessionId)) { result.failed.push(unusedFailure(name, new WireError(wire('wireWork.unused.inUse')))); continue; }
        if ([...deps.preparing].some(id => id.toLowerCase() === target.sessionId.toLowerCase())) {
          result.failed.push(unusedFailure(name, new WireError(wire('wireWork.unused.preparing'))));
          continue;
        }
        const live = [...deps.sessions.keys()].some(id => id.toLowerCase() === target.sessionId.toLowerCase());
        try {
          // For missing retained copies remove only the record. Never count already absent unrecorded copies as deleted.
          if (await deps.files.removeCopy(target.sessionId, target.attachmentId, name, !live) === 'missing' && !record) {
            result.failed.push(unusedFailure(name, new WireError(wire('wireWork.unused.missing'))));
            continue;
          }
          result.removed++;
          if (keptFiles && record) {
            const ids = gone.get(keptFiles[0]) ?? new Set<string>();
            ids.add(record.id.toLowerCase());
            gone.set(keptFiles[0], ids);
          }
        } catch (error) { result.failed.push(unusedFailure(name, error)); }
      }
    } finally {
      cleaning = false;
      if (gone.size) {
        const changes = [...gone].map(([sessionId, ids]) => {
          const current = deps.kept.get(sessionId);
          const files = (current?.files ?? []).filter(file => !ids.has(file.id.toLowerCase()));
          return { sessionId, kept: current && files.length ? { ...current, files } : null };
        });
        // Files are already deleted. If reconciliation fails the next listing shows missing files. Deleting again removes only records.
        deps.store.updateKept(changes);
        for (const change of changes) {
          if (change.kept) deps.kept.set(change.sessionId, change.kept);
          else deps.kept.delete(change.sessionId);
        }
      }
    }
    return result;
  }

  return { remove, cleaning: () => cleaning };
}
