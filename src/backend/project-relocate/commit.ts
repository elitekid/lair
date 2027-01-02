// Commit and recover project folder relocation.
// Use only RelocateCommitDeps. Compare paths with withinPath and samePath and transform them exclusively via createPathMap.
// Acquire holdAdmin synchronously before the first await. Use synchronous rename and journal writes during commit.
import { lstatSync, renameSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Project, Session, SessionFolder, Snapshot, WorktreeRecord } from '../../shared/contracts';
import { WireError, wire, type WireText } from '../../shared/i18n/wire';
import type { RelocatePlan } from '../../shared/requests/project-relocate';
import type { CheckpointVault } from '../checkpoints';
import { samePath, withinPath } from '../path-compare';
import { projectName } from '../requests/projects';
import { mapCompactionPaths, mapSessionHead, mapTurnPaths, visitDelegationPaths, type RelocateRowsInput } from '../store-relocate';
import { readJob, recoveryAction, removeJob, renameRecoveryAction, rollbackArchives, writeJob, type RelocateJob } from './job';
import { repairWorktrees, type RunGit } from './links';
import { createPathMap, type PathMap } from './map';
import { liveWorktree } from './scope';

/** Service dependencies for commit. */
export interface RelocateCommitDeps {
  dataDirectory(): string;
  /** In-memory project object updated in place. */
  project(id: string): Project | undefined;
  sessions: ReadonlyMap<string, Session>;
  folders: ReadonlyMap<string, SessionFolder>;
  /** All worktree records, read-only. */
  worktreeRecords(): WorktreeRecord[];
  /** Update in-memory worktree records from modified copies after the database write. */
  replaceWorktrees(records: WorktreeRecord[]): void;
  /** Read and write ruleTargets without passing all settings. */
  ruleTargets(): Record<string, unknown> | undefined;
  setRuleTargets(next: Record<string, unknown>): void;
  /** Union of checkpoint record and gap keys. */
  checkpointKeys(): string[];
  worktreeSettingsKeys(): string[];
  vault: Pick<CheckpointVault, 'quiesce' | 'archiveMoves' | 'forgetKeys'>;
  runGit: RunGit;
  /** Bring archived conversations back into the database. The move rewrites paths inside turns, and a pack is never rewritten. */
  restoreArchived(ids: Iterable<string>): Promise<void>;
  /** Write finished results that a failed save still holds. Throw if they cannot be written. The returned call sends the reports that waited for them. */
  storeHeldResults(): (() => void) | undefined;
  relocateRows(input: RelocateRowsInput): void;
  readProjectPath(projectId: string): string | undefined;
  /** Acquire administrative locks synchronously per path and return a single release function. */
  holdAdmin(paths: string[]): () => void;
  /** Update scheduled projectPath values in memory after the database write. */
  relocateSchedules(map: PathMap): void;
  invalidateFolders(paths: string[]): void;
  /** All worktree settings source_root values for detecting new key collisions before repair. */
  restartGithubWatch(): void;
  changed(): void;
  snapshot(): Snapshot;
  /** Single app notification for startup recovery results. */
  notify(text: string, i18n?: WireText): void;
  /** Before rename close idle engine connections with matching working folders and block keepalive via engine-keepalive hold. Return a release function. */
  holdEngines(match: (projectPath: string) => boolean): Promise<() => void>;
  /**
   * Close Git status, file browser and file tab watchers under the path to release Windows handles. Resume at the surviving location using the returned function.
   * Runtime watchers may be unavailable to the service, causing EPERM or EBUSY and folderInUse. Resume remaps stored absolute scope and target paths only when the new path survives.
   */
  suspendWatches?(paths: string[]): (map?: PathMap) => void;
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);
/** Does anything exist at this path without following symlinks? */
const present = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
/** Rename errors indicating another program holds the folder. */
const IN_USE_CODES: ReadonlySet<string | undefined> = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** Copy worktree records, mapping sourceRoot, prepRoot, dir, managedDir, copy manifests, apply backups and preparation log paths. */
function mapWorktree(copy: WorktreeRecord, map: PathMap): void {
  copy.sourceRoot = map(copy.sourceRoot);
  copy.dir = map(copy.dir);
  if (copy.prepRoot !== undefined) copy.prepRoot = map(copy.prepRoot);
  if (copy.managedDir !== undefined) copy.managedDir = map(copy.managedDir);
  if (copy.copy) {
    copy.copy.manifestFile = map(copy.copy.manifestFile);
    if (copy.copy.lastApply?.backupDir !== undefined) copy.copy.lastApply.backupDir = map(copy.copy.lastApply.backupDir);
  }
  if (copy.setup) copy.setup.logFile = map(copy.setup.logFile);
}

function mapHistory(session: Session, map: PathMap): void {
  for (const turn of session.turns) mapTurnPaths(turn, map);
  for (const item of session.compactions ?? []) mapCompactionPaths(item, map);
}

export function createRelocateCommit(deps: RelocateCommitDeps) {
  /** In-memory commit flag. Together with the journal it prevents concurrent commits. */
  let running = false;

  async function commit(plan: RelocatePlan, options?: { rename: true }): Promise<Snapshot> {
    const renaming = options?.rename === true;
    const dataDir = deps.dataDirectory();
    // Reject if a journal exists or a commit is running.
    if (running || readJob(dataDir)) throw new WireError(wire('wireWork.relocate.jobBusy'), '이미 다른 프로젝트 폴더 위치 바꾸기가 진행 중입니다. 끝난 뒤 다시 시도해 주세요.');
    running = true;
    let release: (() => void) | undefined;
    let unquiesce: (() => void) | undefined;
    let releaseKept: (() => void) | undefined;
    let resumeWatches: ((map?: PathMap) => void) | undefined;
    let sendReports: (() => void) | undefined;
    let renameTried = false;
    let watchMap: PathMap | undefined;
    try {
      // Lock synchronously before the first await. Include old and new paths and linked worktrees outside the project, excluding removed records.
      const { from, to } = plan;
      // A path is inside the old folder when the move rewrites it. The map also covers a Windows folder restored on another system.
      const map = createPathMap(from, to);
      const inside = (record: WorktreeRecord): boolean => [record.sourceRoot, record.dir, record.prepRoot, record.managedDir].some(path => path !== undefined && map(path) !== path);
      const records = deps.worktreeRecords().filter(inside);
      release = deps.holdAdmin([from, to, ...records.filter(liveWorktree).map(record => record.dir)]);
      // A held result still carries the old paths. Store it first, or a later save retry would write them over the moved ones.
      sendReports = deps.storeHeldResults();
      const ids = new Set(plan.sessionIds);
      for (const record of records) for (const id of record.sessionIds) ids.add(id);
      // Before the journal: if a pack cannot be read, the move stops with nothing changed.
      await deps.restoreArchived(ids);
      const project = deps.project(plan.projectId);
      if (!project || !samePath(project.path, from)) throw new WireError(wire('wireWork.relocate.changed'), '미리보기 뒤에 프로젝트 폴더 경로가 바뀌어서 위치를 바꾸지 않았습니다. 다시 미리보기를 해 주세요.');
      if (renaming) watchMap = map;

      // Check conflicts without writing. Reject existing archive directories under new keys.
      const oldKeys = deps.checkpointKeys().filter(key => map(key) !== key);
      const settingsKeys = deps.worktreeSettingsKeys();
      map.prepare(collect => {
        oldKeys.forEach(collect);
        settingsKeys.forEach(collect);
        for (const record of records) { collect(record.sourceRoot); collect(record.dir); }
        for (const item of plan.unmanagedWorktrees) collect(item.path);
      });
      const pairs = oldKeys.map(key => ({ from: key, to: map(key) }));
      const conflict = (): WireError => new WireError(wire('wireWork.relocate.archiveConflict'), '새 경로에 이미 되돌리기 기록이 있어 폴더 위치를 바꾸지 않았습니다.');
      const first = deps.vault.archiveMoves(pairs);
      if (first.some(move => move.conflict)) throw conflict();
      // Check new worktree setting keys before repair as well as inside the store-relocate transaction.
      if (settingsKeys.some(key => map(key) !== key && settingsKeys.some(other => samePath(other, map(key))))) {
        throw new WireError(wire('wireWork.relocate.settingsConflict'), '새 경로에 이미 작업트리 설정이 있어 위치를 바꾸지 않았습니다.');
      }

      // Persist the job journal.
      const job: RelocateJob = { version: 1, projectId: plan.projectId, from, to, planId: plan.planId, stage: 'started', at: Date.now(),
        archives: first.filter(move => move.exists).map(move => ({ from: move.fromDir, to: move.toDir, done: false })), ...(renaming ? { rename: true as const } : {}) };
      writeJob(dataDir, job);

      /** On rename failure after repair starts (linking or links), clear the journal and suggest locating the folder without reversing rename. Earlier, reverse rename and restore archives if only the new path exists. */
      const abandonRename = (error: unknown): never => {
        if (job.stage === 'linking' || job.stage === 'links') {
          // Keep the renamed folder but restore old archive keys to prevent collisions during location lookup. Retain the journal on failure.
          const kept = rollbackArchives(job);
          if (kept.length) throw new WireError(wire('wireWork.relocate.archiveRollbackFailed', { reason: messageOf(error), items: kept.join(' / ') }));
          try { removeJob(dataDir); } catch { /* Startup recovery follows the same guidance if the journal remains. */ }
          throw new WireError(wire('wireWork.rename.locateNeeded', { to, reason: messageOf(error) }));
        }
        const failures = rollbackArchives(job);
        let reversed = false;
        if (present(to) && !present(from)) { try { renameSync(to, from); reversed = true; } catch { reversed = false; } }
        else reversed = present(from) && !present(to);
        if (reversed && !failures.length) { removeJob(dataDir); throw error; }
        // On rollback failure or ambiguous paths, preserve the journal without overwriting anything. Reevaluate on next startup.
        if (reversed) throw new WireError(wire('wireWork.relocate.archiveRollbackFailed', { reason: messageOf(error), items: failures.join(' / ') }));
        throw new WireError(wire('wireWork.rename.rollbackFailed', { reason: messageOf(error), to }));
      };

      // Close idle engine connections and watchers, rename on disk and record 'renamed'. If rename fails, clear the journal and rethrow because nothing moved.
      if (renaming) {
        renameTried = true;
        try {
          releaseKept = await deps.holdEngines(path => withinPath(from, path));
          resumeWatches = deps.suspendWatches?.([from]);
          // Recheck destination absence and source directory immediately before rename without await. POSIX rename could overwrite an empty folder created during earlier waits.
          if (present(to)) throw new WireError(wire('wireWork.rename.exists', { path: to }));
          if (!lstatSync(from, { throwIfNoEntry: false })?.isDirectory()) throw new WireError(wire('wireWork.rename.notDirectory'));
          try { renameSync(from, to); } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            removeJob(dataDir);
            if (IN_USE_CODES.has(code)) throw new WireError(wire('wireWork.rename.folderInUse'));
            throw new WireError(wire('wireWork.rename.failed', { reason: messageOf(error) }));
          }
        } catch (error) {
          // Rename never happened, possibly because closing engine connections failed. Remove the journal.
          try { removeJob(dataDir); } catch { /* Already removed. */ }
          throw error;
        }
        // Rename completed. A failed journal update leaves 'started', but recovery checks disk state.
        try { writeJob(dataDir, { ...job, stage: 'renamed' }); job.stage = 'renamed'; } catch (error) { abandonRename(error); }
      }

      /** Reverse archive moves, clear the journal and throw. Retain the journal for startup retry if rollback is incomplete. */
      const abandon = (error: unknown, repairKept = false): never => {
        if (renaming) return abandonRename(error);
        const failures = rollbackArchives(job);
        if (!failures.length) removeJob(dataDir);
        // Report under the new key that repair remains in place because it reflects the actual disk location.
        const base: unknown = repairKept ? new WireError(wire('wireWork.relocate.dbFailedRepairKept', { reason: messageOf(error) })) : error;
        if (failures.length) throw new WireError(wire('wireWork.relocate.archiveRollbackFailed', { reason: messageOf(base), items: failures.join(' / ') }));
        if (base instanceof WireError) throw base;
        throw new Error(messageOf(base));
      };

      // Wait for active checkpoint archive operations and block new ones. Rename directories individually and record done.
      try {
        unquiesce = await deps.vault.quiesce(oldKeys);
        const again = deps.vault.archiveMoves(pairs);
        if (again.some(move => move.conflict)) throw conflict();
        let added = false;
        for (const move of again) {
          if (move.exists && !job.archives.some(item => item.from === move.fromDir)) { job.archives.push({ from: move.fromDir, to: move.toDir, done: false }); added = true; }
        }
        job.stage = 'archive';
        if (added) writeJob(dataDir, job);
        for (const item of job.archives) {
          renameSync(item.from, item.to);
          item.done = true;
          writeJob(dataDir, job);
        }
      } catch (error) { abandon(error); }

      // Group active 'worktree' records by new source for git worktree repair. Include unmanaged worktrees.
      const repos: Array<{ sourceRoot: string; worktreeDirs: string[] }> = [];
      const repoOf = (sourceRoot: string): { sourceRoot: string; worktreeDirs: string[] } => {
        let repo = repos.find(item => samePath(item.sourceRoot, sourceRoot));
        if (!repo) { repo = { sourceRoot, worktreeDirs: [] }; repos.push(repo); }
        return repo;
      };
      const addDir = (repo: { worktreeDirs: string[] }, dir: string): void => { if (!repo.worktreeDirs.some(item => samePath(item, dir))) repo.worktreeDirs.push(dir); };
      // Git fails the whole repair on a missing path. Another system's worktrees stay in the records after the move, so judge each
      // folder. A move from such a project also leaves worktrees that did not arrive.
      const arrived = (dir: string): boolean => isAbsolute(dir) && (isAbsolute(from) || present(dir));
      for (const record of records) if (record.stage !== 'removed' && record.kind === 'worktree' && arrived(map(record.dir))) addDir(repoOf(map(record.sourceRoot)), map(record.dir));
      let repairRan = false;
      try {
        // Record 'linking' immediately before repair. Subsequent failures prompt location lookup without reversing rename.
        if (renaming) { writeJob(dataDir, { ...job, stage: 'linking' }); job.stage = 'linking'; }
        // Group each unmanaged worktree under the root that discovered it.
        for (const item of plan.unmanagedWorktrees) addDir(repoOf(item.root), map(item.path));
        repairRan = repos.some(repo => repo.worktreeDirs.length > 0);
        let result: Awaited<ReturnType<typeof repairWorktrees>>;
        try { result = await repairWorktrees(deps.runGit, repos); } catch (error) { result = { ok: false, repaired: [], failed: { sourceRoot: to, out: messageOf(error) } }; }
        if (!result.ok) {
          const out = result.failed?.out.trim().slice(0, 500).replace(/[\uD800-\uDBFF]$/, '') ?? '';
          throw new WireError(wire('wireWork.relocate.repairFailed', { out }), `Git 작업트리 연결을 새 경로에 맞추지 못해 폴더 위치를 바꾸지 않았습니다. Git 출력: ${out}`);
        }
        job.stage = 'links';
        writeJob(dataDir, job);
      } catch (error) { abandon(error); }

      // Write copies of in-memory objects in one database transaction. Avoid await through the memory update.
      const originals = [...ids].flatMap(id => { const session = deps.sessions.get(id); return session ? [session] : []; });
      const folderOriginals = [...deps.folders.values()].filter(folder => folder.path !== undefined && map(folder.path) !== folder.path);
      const targets = deps.ruleTargets();
      // For rename and relocation derive the current folder name using projectName on the new path. Preserve the default organizational folder name.
      // Reread the current project before updating it because other requests may have replaced it during awaits, e.g. saving auto-compaction thresholds.
      const live = deps.project(plan.projectId) ?? project;
      const worktreeCopies = records.map(record => structuredClone(record));
      // Collect only original strings before the database write. Skip schedule updates when the path is unchanged.
      try {
        map.prepare(collect => {
          if (targets) Object.keys(targets).forEach(collect);
          for (const folder of live.folders ?? []) collect(folder.path);
          for (const folder of folderOriginals) if (folder.path !== undefined) collect(folder.path);
          for (const copy of worktreeCopies) mapWorktree(copy, collect);
          for (const session of originals) {
            mapSessionHead(session, collect);
            mapHistory(session, collect);
            visitDelegationPaths(session, collect);
          }
          deps.relocateSchedules(collect);
        });
      } catch (error) { abandon(error, repairRan); }
      const nextTargets = targets && Object.keys(targets).some(key => map(key) !== key) ? Object.fromEntries(Object.entries(targets).map(([key, value]) => [map(key), value])) : undefined;
      const projectCopy: Project = { ...live, name: projectName(to), path: to,...(live.folders ? { folders: live.folders.map(folder => ({ ...folder, path: map(folder.path) })) } : {}) };
      const queues: RelocateRowsInput['queues'] = new Map();
      const sessionCopies = originals.map(session => mapSessionHead(session, map, queues));
      const folderCopies = folderOriginals.map(folder => ({ ...folder, ...(folder.path !== undefined ? { path: map(folder.path) } : {}) }));
      for (const copy of worktreeCopies) mapWorktree(copy, map);
      try {
        deps.relocateRows({ projectId: plan.projectId, from, to, map, project: projectCopy, sessions: sessionCopies, queues, folders: folderCopies, worktrees: worktreeCopies, ...(nextTargets ? { settingsRuleTargets: nextTargets } : {}) });
      } catch (error) { abandon(error, repairRan); }
      // The database commit succeeded. Continue after journal errors because recovery checks the stored project path.
      try { job.stage = 'db'; writeJob(dataDir, job); } catch { /* Recovery checks the database. */ }

      // Copy values into original in-memory objects to preserve references.
      try {
        Object.assign(live, { name: projectCopy.name, path: projectCopy.path,...(projectCopy.folders ? { folders: projectCopy.folders } : {}) });
        originals.forEach((session, index) => {
          const copy = sessionCopies[index];
          if (!copy) return;
          Object.assign(session, { projectPath: copy.projectPath, ...(copy.chatFolder ? { chatFolder: copy.chatFolder } : {}), ...(copy.pendingAttachments ? { pendingAttachments: copy.pendingAttachments } : {}) });
          // Otherwise the next save would restore the old path.
          mapHistory(session, map);
        });
        folderOriginals.forEach((folder, index) => { const copy = folderCopies[index]; if (copy) Object.assign(folder, copy); });
        deps.replaceWorktrees(worktreeCopies);
        if (nextTargets) deps.setRuleTargets(nextTargets);
        deps.relocateSchedules(map);
        // Invalidate while quiesce ensures no active work.
        deps.vault.forgetKeys(oldKeys);
        deps.invalidateFolders([from, to]);
        deps.restartGithubWatch();
        deps.changed();
      } finally {
        // Clear the journal even on memory update failure because the database already contains the new path.
        removeJob(dataDir);
      }
      return deps.snapshot();
    } finally {
      unquiesce?.();
      release?.();
      // Release the engine hold and restart watchers at the surviving path, normally new on success and old after rollback.
      releaseKept?.();
      if (renameTried) {
        // Check actual disk state. Remap only when the new path alone exists. Keep paths unchanged after rollback or pre-rename failure.
        let remap: PathMap | undefined;
        try { if (present(plan.to) && !present(plan.from)) remap = watchMap; } catch { remap = undefined; }
        try { resumeWatches?.(remap); } catch { /* Preserve the commit result if resumption fails. */ }
        // Refresh the UI and stale Git missing-folder cache after reversing rename. Repeating this after success is harmless.
        try { deps.invalidateFolders([plan.from, plan.to]); } catch { /* The 10-second cache expiry covers invalidation failures. */ }
        try { deps.changed(); } catch { /* Ignore notification failure. */ }
      }
      running = false;
      // A report can start its parent, so send it only after the move, when the folder path is current and unlocked.
      try { sendReports?.(); } catch { /* The child reports again when it is next idle or at boot. */ }
    }
  }

  /** Recover rename jobs at startup via renameRecoveryAction in job.ts. The enclosing try converts exceptions to recoverFailed notifications. */
  function recoverRename(job: RelocateJob): void {
    const dataDir = deps.dataDirectory();
    const action = renameRecoveryAction(job, deps.readProjectPath(job.projectId), { fromExists: present(job.from), toExists: present(job.to) });
    if (action === 'finished') {
      removeJob(dataDir);
      deps.notify(/* i18n-keep: Korean fallback for the wire key in notification history. */ `앱이 꺼져 중단됐던 프로젝트 이름 바꾸기를 이어서 끝냈습니다(${job.from} → ${job.to}).`, wire('wireWork.rename.recoveredRenamed', { from: job.from, to: job.to }));
      return;
    }
    if (action === 'locate') {
      // Leave the folder renamed but restore old archive keys to avoid location lookup collisions. Keep the journal for startup retry on failure.
      const failures = rollbackArchives(job);
      if (failures.length) {
        const items = failures.join(' / ');
        deps.notify(/* i18n-keep: Korean fallback for the wire key in notification history. */ `앱이 꺼져 중단됐던 프로젝트 이름 바꾸기를 되돌리다가 보관 폴더 일부를 되돌리지 못했습니다. 작업 기록을 남겨 두었으니 앱을 다시 켜면 다시 시도합니다: ${items}`, wire('wireWork.relocate.rollbackIncomplete', { items }));
        return;
      }
      removeJob(dataDir);
      deps.notify(/* i18n-keep: Korean fallback for the wire key in notification history. */ `앱이 꺼져 중단된 프로젝트 이름 바꾸기가 있습니다. 폴더는 새 이름(${job.to})에 있으니 '위치 찾기'로 이어 붙여 주세요.`, wire('wireWork.rename.recoverLocate', { to: job.to }));
      return;
    }
    const keep = (): void => deps.notify(/* i18n-keep: Korean fallback for the wire key in notification history. */ `앱이 꺼져 중단됐던 프로젝트 이름 바꾸기를 안전하게 되돌리지 못했습니다. 옛 폴더(${job.from})와 새 폴더(${job.to})의 상태를 확인해 주세요. 작업 기록을 남겨 두었습니다.`, wire('wireWork.rename.recoverKept', { from: job.from, to: job.to }));
    if (action === 'keep') { keep(); return; }
    let reversed = true;
    if (action === 'rollback-rename') { try { renameSync(job.to, job.from); } catch { reversed = false; } }
    const failures = rollbackArchives(job);
    if (!reversed) { keep(); return; }
    if (failures.length) {
      const items = failures.join(' / ');
      deps.notify(/* i18n-keep: Korean fallback for the wire key in notification history. */ `앱이 꺼져 중단됐던 프로젝트 이름 바꾸기를 되돌리다가 보관 폴더 일부를 되돌리지 못했습니다. 작업 기록을 남겨 두었으니 앱을 다시 켜면 다시 시도합니다: ${items}`, wire('wireWork.relocate.rollbackIncomplete', { items }));
      return;
    }
    removeJob(dataDir);
    deps.notify(/* i18n-keep: Korean fallback for the wire key in notification history. */ '앱이 꺼져 중단됐던 프로젝트 이름 바꾸기를 되돌렸습니다. 폴더 이름은 원래대로입니다.', wire('wireWork.rename.recoverRolledBack'));
  }

  /** At startup use the stored project path to finish or roll back any remaining job. Memory already reflects the database. */
  function recover(): void {
    const dataDir = deps.dataDirectory();
    try {
      const job = readJob(dataDir);
      if (!job) return;
      if (job.rename === true) { recoverRename(job); return; }
      if (recoveryAction(job, deps.readProjectPath(job.projectId)) === 'finished') {
        removeJob(dataDir);
        deps.notify(/* i18n-keep: Korean fallback for the wire key in notification history. */ `앱이 꺼져 중단됐던 프로젝트 폴더 위치 바꾸기를 이어서 끝냈습니다(${job.from} → ${job.to}).`, wire('wireWork.relocate.recovered', { from: job.from, to: job.to }));
        return;
      }
      const failures = rollbackArchives(job);
      if (failures.length) {
        // Retain the journal for startup retry if any archive folder could not be restored. Meanwhile jobBusy blocks new commits.
        const items = failures.join(' / ');
        deps.notify(/* i18n-keep: Korean fallback for the wire key in notification history. */ `앱이 꺼져 중단됐던 프로젝트 폴더 위치 바꾸기를 되돌리다가 보관 폴더 일부를 되돌리지 못했습니다. 작업 기록을 남겨 두었으니 앱을 다시 켜면 다시 시도합니다: ${items}`, wire('wireWork.relocate.rollbackIncomplete', { items }));
        return;
      }
      removeJob(dataDir);
      deps.notify(/* i18n-keep: Korean fallback for the wire key in notification history. */ '앱이 꺼져 중단됐던 프로젝트 폴더 위치 바꾸기를 되돌렸습니다. 프로젝트는 이전 경로 그대로입니다.', wire('wireWork.relocate.rolledBack'));
    } catch (error) {
      const reason = messageOf(error);
      deps.notify(/* i18n-keep: Korean fallback for the wire key in notification history. */ `프로젝트 폴더 위치 바꾸기 작업 기록을 정리하지 못했습니다. ${reason}`, wire('wireWork.relocate.recoverFailed', { reason }));
    }
  }

  return { commit, recover };
}

export type RelocateCommit = ReturnType<typeof createRelocateCommit>;
