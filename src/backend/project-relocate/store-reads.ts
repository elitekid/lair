// Storage queries for relocation and rename impact checks, extracted from service.ts projectRelocateDeps. Accept only the required readers.
import type { SessionArchive } from '../session-archive';
import type { SessionStore } from '../store';
import type { RelocateCommitDeps } from './commit';
import type { RelocateScopeDeps } from './scope';

/** Union of checkpoint record and gap keys. */
export const checkpointKeysOf = (store: Pick<SessionStore, 'checkpointKeys' | 'checkpointGapKeys'>): string[] => [...new Set([...store.checkpointKeys(), ...store.checkpointGapKeys()])];

/** Storage and archive fields of RelocateCommitDeps extracted from the service.ts commit flow. */
export function relocateCommitStoreDeps(store: Pick<SessionStore, 'directory' | 'checkpointKeys' | 'checkpointGapKeys' | 'relocateProjectRows' | 'readProjectPath' | 'worktreeSettingsKeys'>, archive: Pick<SessionArchive, 'restore'>):
  Pick<RelocateCommitDeps, 'dataDirectory' | 'checkpointKeys' | 'restoreArchived' | 'relocateRows' | 'readProjectPath' | 'worktreeSettingsKeys'> {
  return {
    dataDirectory: () => store.directory,
    checkpointKeys: () => checkpointKeysOf(store),
    restoreArchived: async ids => { for (const id of ids) await archive.restore(id); },
    relocateRows: input => store.relocateProjectRows(input),
    readProjectPath: projectId => store.readProjectPath(projectId),
    worktreeSettingsKeys: () => store.worktreeSettingsKeys(),
  };
}

/** RelocateScopeDeps fields supplied by storage queries. */
export function relocateStoreReads(store: Pick<SessionStore, 'readProjectSources' | 'browserProjectKeys' | 'checkpointKeys' | 'checkpointGapKeys' | 'ruleTargetKeys' | 'githubPrFolders'>):
  Pick<RelocateScopeDeps, 'sources' | 'browserKeys' | 'checkpointKeys' | 'ruleTargetKeys' | 'githubPrFolders'> {
  return {
    sources: projectId => store.readProjectSources(projectId),
    browserKeys: () => store.browserProjectKeys(),
    checkpointKeys: () => checkpointKeysOf(store),
    ruleTargetKeys: () => store.ruleTargetKeys(),
    githubPrFolders: () => store.githubPrFolders(),
  };
}
