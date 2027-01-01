import { putDelegationPaths, putLive, settleDelegations, settleLive } from './store-live';
import { touchLive } from './live-copies';
import { visitDelegationPaths, type RelocateRowsInput } from './store-relocate';
import type { PathMap } from './project-relocate/map';
import { favoritePathKey } from './path-compare';
import type { FavoriteRow, ListedFavorite } from './store-types';
import type { FavoriteScope } from '../shared/requests/file-favorites';
import type { Project, Session, SessionFolder, WorktreeRecord, WorktreeSettings } from '../shared/contracts';
import { WireError, wire } from '../shared/i18n/wire';
import type { ProjectSourceRecord } from './store-types';
import { SaveRows, commitSaveRows, type SaveResult as Result } from './store-delegations';
import { runSessionRows, writeSession, type SaveState } from './store-native-save';
import { storeNative, sqliteError, type SessionDb } from './store-native';

function decode<T>(result: Result): T[] {
  return result.rows.map(raw => JSON.parse(raw) as T);
}

function first<T>(result: Result): T | undefined {
  return result.rows.length ? JSON.parse(result.rows[0]) as T : undefined;
}

interface CheckEvent { id: string; record: Record<string, unknown> }

export interface PlacesState extends SaveState {
  unseenFailEvents?: Map<string, CheckEvent[]>;
  readScopedRolePolicyFields(value: Record<string, unknown>): Pick<Project, 'rolePolicy' | 'rolePolicyState'>;
}

function checked(result: Result, limit?: number, state?: PlacesState): Result {
  switch (result.code) {
    case 0: return result;
    case 2: throw sqliteError(result);
    case 41: throw new WireError(wire('wireRecords.store.folderDuplicate'), '저장된 대화 폴더의 이름이나 번호가 겹쳐. 원본을 보존하고 시작을 멈췄어.');
    case 42: throw new WireError(wire('wireRecords.store.projectPathDuplicate'), '저장된 프로젝트의 경로가 겹쳐. 원본을 보존하고 시작을 멈췄어.');
    case 43: throw new WireError(wire('wireRecords.store.folderUnlinkInvalid'), '해제할 대화 폴더와 미분류 대화를 확인해 줘.');
    case 44: throw new WireError(wire('wireRecords.store.folderUnlinkNotFound'), '해제할 대화 폴더를 찾을 수 없어.');
    case 45: throw new WireError(wire('wireRecords.store.projectUnlinkInvalid'), '해제할 프로젝트를 확인해 줘.');
    case 46: throw new WireError(wire('wireRecords.store.projectUnlinkNotFound'), '해제할 프로젝트를 찾을 수 없어.');
    case 47: throw new WireError(wire('wireRecords.store.projectMaterialFormat'), '프로젝트 자료 기록의 형식을 확인해 줘.');
    case 48: throw new WireError(wire('wireRecords.store.projectNotFound'), '프로젝트를 찾을 수 없어.');
    case 49: throw new WireError(wire('wireRecords.store.projectMaterialLimit', { limit: String(limit) }), `프로젝트 자료는 ${limit}개까지 둘 수 있어. 안 쓰는 자료를 빼 줘.`);
    case 50: throw new WireError(wire('wireRecords.store.projectMaterialRemoveInvalid'), '뺄 프로젝트 자료를 확인해 줘.');
    case 52: throw new WireError(wire('wireWork.relocate.settingsConflict'), '새 경로에 이미 작업트리 설정이 있어 위치를 바꾸지 않았습니다.');
    case 53: throw new WireError(wire('wireWork.relocate.archiveConflict'), '새 경로에 이미 체크포인트 기록이 있어 위치를 바꾸지 않았습니다.');
    case 54: throw new Error('relocate: unreadable worktree_settings row ' + first<string>(result));
    case 55: throw new Error('relocate: unreadable checkpoints row ' + first<number>(result));
    case 56: throw new Error('relocate: unreadable app_settings row');
    case 57: throw new WireError(wire('wireRecords.store.folderFormat'), '저장된 대화 폴더의 형식을 확인할 수 없어. 원본을 보존하고 시작을 멈췄어.');
    case 58: throw new WireError(wire('wireRecords.store.projectFormat'), '저장된 프로젝트의 형식을 확인할 수 없어. 원본을 보존하고 시작을 멈췄어.');
    case 59: throw new WireError(wire('wireRecords.store.worktreeRecordFormat'), '저장된 작업트리 기록의 형식을 확인할 수 없어. 원본을 보존하고 시작을 멈췄어.');
    case 60: throw new WireError(wire('wireRecords.store.worktreeSettingFormat'), '저장된 작업트리 설정의 형식을 확인할 수 없어. 원본을 보존하고 시작을 멈췄어.');
    case 61: throw new Error('relocate: project id mismatch');
    case 51: if (state) throw new state.TemporaryWriteError();
  }
  throw new Error(result.message);
}

function trees(values: WorktreeRecord[]): string[] {
  return values.flatMap(tree => [tree.id, JSON.stringify(tree)]);
}

function projectRecord(value: Project & { rolePolicyRaw?: unknown }): string {
  const { rolePolicyRaw = value.rolePolicy, ...rest } = value;
  return JSON.stringify({ ...rest, rolePolicy: rolePolicyRaw });
}

// Collect session rows and update fingerprints and delegation state only after the unlink transaction commits.
function unlink(db: SessionDb, state: PlacesState, sessions: Session[], run: (rows: SaveRows) => Result): void {
  const rows = new SaveRows();
  try {
    for (const session of sessions) {
      if (state.isTemporary(session.id)) continue;
      if (!state.removed.has(session.id)) writeSession(db, state, session, false, undefined, rows);
    }
    commitSaveRows(checked(runSessionRows(db, state, rows, () => {
      try { return run(rows); }
      finally { for (const id of rows.targets) touchLive(id); }
    })));
  } catch (error) {
    for (const session of sessions) state.forget(session.id);
    throw error;
  }
}

interface Native {
  spRelocateProject(db: SessionDb, args: string[], ...sessions: ReturnType<SaveRows['sessionValues']>): Result;
  spRenameFavorites(db: SessionDb, args: string[]): Result;
  spRelocationPaths(db: SessionDb, args: string[]): Result;
  spFavoritePaths(db: SessionDb, args: string[]): Result;
  spFavoriteSeen(db: SessionDb, args: string[]): Result;
  spFavoriteRemove(db: SessionDb, args: string[]): Result;
  spFavoriteInsert(db: SessionDb, args: string[]): Result;
  spFavoriteText(db: SessionDb, args: string[]): Result;
  spFavoriteRows(db: SessionDb, args: string[]): Result;
  spFavoriteCount(db: SessionDb, args: string[]): Result;
  spFavoriteFind(db: SessionDb, args: string[]): Result;
  spReadFolders(db: SessionDb, args: string[]): Result;
  spReadProjects(db: SessionDb, args: string[]): Result;
  spSaveFolder(db: SessionDb, args: string[]): Result;
  spSaveFolderWithProject(db: SessionDb, args: string[]): Result;
  spRemoveFolder(db: SessionDb, args: string[], ...sessions: ReturnType<SaveRows['sessionValues']>): Result;
  spSaveProject(db: SessionDb, args: string[]): Result;
  spRemoveProject(db: SessionDb, args: string[], ...sessions: ReturnType<SaveRows['sessionValues']>): Result;
  spReadProjectPath(db: SessionDb, args: string[]): Result;
  spReadProjectSources(db: SessionDb, args: string[]): Result;
  spSaveProjectSource(db: SessionDb, args: string[]): Result;
  spRemoveProjectSource(db: SessionDb, args: string[]): Result;
  spReadWorktrees(db: SessionDb, args: string[]): Result;
  spReadWorktreeSettings(db: SessionDb, args: string[]): Result;
  spWorktreeSettingsKeys(db: SessionDb, args: string[]): Result;
  spSaveWorktreeSettings(db: SessionDb, args: string[]): Result;
  spReadEngineModels(db: SessionDb, args: string[]): Result;
  spSaveEngineModels(db: SessionDb, args: string[]): Result;
  spRemoveEngineModels(db: SessionDb, args: string[]): Result;
  spDeleteWorktrees(db: SessionDb, args: string[]): Result;
  spSaveWorktree(db: SessionDb, args: string[]): Result;
  spGithubPrRow(db: SessionDb, args: string[]): Result;
  spSaveGithubPr(db: SessionDb, args: string[]): Result;
  spSaveGithubPrCreate(db: SessionDb, args: string[]): Result;
  spReadGithubPrCreate(db: SessionDb, args: string[]): Result;
  spFindGithubPrs(db: SessionDb, args: string[]): Result;
  spReadGithubPr(db: SessionDb, args: string[]): Result;
  spListOpenGithubPrs(db: SessionDb, args: string[]): Result;
  spFindGithubPrsByFolder(db: SessionDb, args: string[]): Result;
  spGithubPrsForViews(db: SessionDb, args: string[]): Result;
  spInsertGithubCheckEvent(db: SessionDb, args: string[]): Result;
  spUpdateGithubCheckEvent(db: SessionDb, args: string[]): Result;
  spListGithubCheckEvents(db: SessionDb, args: string[]): Result;
  spSaveGithubIssueLink(db: SessionDb, args: string[]): Result;
  spReadGithubIssueLink(db: SessionDb, args: string[]): Result;
}

export function readFolders(db: SessionDb, _state: PlacesState): Map<string, SessionFolder> {
  return new Map(decode<SessionFolder>(checked(storeNative<Native>().spReadFolders(db, []))).map(row => [row.id, row]));
}

export function readProjects(db: SessionDb, state: PlacesState): Map<string, Project> {
  return new Map(decode<Project>(checked(storeNative<Native>().spReadProjects(db, []))).map(({ rolePolicy, ...row }) =>
    [row.id, { ...row, ...state.readScopedRolePolicyFields({ id: row.id, rolePolicy }) }]));
}

export function saveFolder(db: SessionDb, _state: PlacesState, value: SessionFolder): void {
  checked(storeNative<Native>().spSaveFolder(db, [value.id, JSON.stringify(value)]));
}

export function saveFolderWithProject(db: SessionDb, _state: PlacesState, value: SessionFolder, projectValue?: Project, relinked: WorktreeRecord[] = []): void {
  checked(storeNative<Native>().spSaveFolderWithProject(db, [value.id, JSON.stringify(value), projectValue?.id ?? '', projectValue ? projectRecord(projectValue) : '', ...trees(projectValue ? relinked : [])]));
}

export function removeFolder(db: SessionDb, state: PlacesState, folderId: string, unfiledSessions: Session[]): void {
  unlink(db, state, unfiledSessions, rows => storeNative<Native>().spRemoveFolder(
    db, [folderId, ...unfiledSessions.map(session => typeof session.folderId)], ...rows.sessionValues()));
}

export function saveProject(db: SessionDb, _state: PlacesState, value: Project, relinked: WorktreeRecord[] = []): void {
  checked(storeNative<Native>().spSaveProject(db, [value.id, projectRecord(value), ...trees(relinked)]));
}

export function removeProject(db: SessionDb, state: PlacesState, projectId: string, unlinked: Session[] = []): void {
  unlink(db, state, unlinked, rows => storeNative<Native>().spRemoveProject(
    db, [projectId, ...unlinked.map(session => typeof session.projectId)], ...rows.sessionValues()));
}

export function readProjectPath(db: SessionDb, projectId: string): string | undefined {
  return first(checked(storeNative<Native>().spReadProjectPath(db, [projectId])));
}

export function readProjectSources(db: SessionDb, _state: PlacesState, projectId?: string): ProjectSourceRecord[] {
  return decode(checked(storeNative<Native>().spReadProjectSources(db, projectId === undefined ? [] : [projectId])));
}

export function saveProjectSource(db: SessionDb, _state: PlacesState, value: ProjectSourceRecord, options: { limit?: number } = {}): void {
  checked(storeNative<Native>().spSaveProjectSource(db, [value.projectId, value.id, JSON.stringify(value), String(options.limit)]), options.limit);
}

export function removeProjectSource(db: SessionDb, projectId: string, id: string): boolean {
  return checked(storeNative<Native>().spRemoveProjectSource(db, [projectId, id])).value > 0;
}

export function readWorktrees(db: SessionDb, _state: PlacesState): Map<string, WorktreeRecord> {
  return new Map(decode<WorktreeRecord>(checked(storeNative<Native>().spReadWorktrees(db, []))).map(row => [row.id, row]));
}

export function readWorktreeSettings(db: SessionDb, _state: PlacesState): Map<string, WorktreeSettings> {
  return new Map(decode<WorktreeSettings>(checked(storeNative<Native>().spReadWorktreeSettings(db, []))).map(row => [row.sourceRoot, row]));
}

export function worktreeSettingsKeys(db: SessionDb): string[] {
  return decode(checked(storeNative<Native>().spWorktreeSettingsKeys(db, [])));
}

export function saveWorktreeSettings(db: SessionDb, _state: PlacesState, value: WorktreeSettings): void {
  checked(storeNative<Native>().spSaveWorktreeSettings(db, [value.sourceRoot, JSON.stringify(value)]));
}

export function readEngineModels(db: SessionDb): Map<string, unknown> {
  return new Map(decode<[string, unknown]>(checked(storeNative<Native>().spReadEngineModels(db, []))));
}

export function saveEngineModels(db: SessionDb, key: string, value: unknown): void {
  checked(storeNative<Native>().spSaveEngineModels(db, [key, JSON.stringify(value)]));
}

export function removeEngineModels(db: SessionDb, key: string): void {
  checked(storeNative<Native>().spRemoveEngineModels(db, [key]));
}

export function deleteWorktrees(db: SessionDb, ids: readonly string[]): void {
  checked(storeNative<Native>().spDeleteWorktrees(db, [JSON.stringify(ids)]));
}

export function saveWorktree(db: SessionDb, _state: PlacesState, value: WorktreeRecord): void {
  checked(storeNative<Native>().spSaveWorktree(db, [value.id, JSON.stringify(value)]));
}

export function githubPrRow(db: SessionDb, id: string): { record: string } | undefined {
  return first(checked(storeNative<Native>().spGithubPrRow(db, [id])));
}

export function saveGithubPr(db: SessionDb, value: Record<string, unknown> & { host: string; baseRepo: string; number: number }): void {
  checked(storeNative<Native>().spSaveGithubPr(db, [value.host, value.baseRepo, String(value.number), JSON.stringify(value), JSON.stringify(Object.keys(value))]));
}

export function saveGithubPrCreate(db: SessionDb, id: string, value: Record<string, unknown>): void {
  checked(storeNative<Native>().spSaveGithubPrCreate(db, [id, JSON.stringify(value)]));
}

export function readGithubPrCreate(db: SessionDb, id: string): Record<string, unknown> | undefined {
  return first(checked(storeNative<Native>().spReadGithubPrCreate(db, [id])));
}

export function findGithubPrs(db: SessionDb, host: string, headRepo: string, headBranch: string): Array<Record<string, unknown>> {
  return decode(checked(storeNative<Native>().spFindGithubPrs(db, [host, headRepo, headBranch])));
}

export function readGithubPr(db: SessionDb, host: string, baseRepo: string, number: number): Record<string, unknown> | undefined {
  return first(checked(storeNative<Native>().spReadGithubPr(db, [host, baseRepo, String(number)])));
}

export function listOpenGithubPrs(db: SessionDb): Array<Record<string, unknown>> {
  return decode(checked(storeNative<Native>().spListOpenGithubPrs(db, [])));
}

export function findGithubPrsByFolder(db: SessionDb, folder: string): Array<Record<string, unknown>> {
  return decode(checked(storeNative<Native>().spFindGithubPrsByFolder(db, [folder])));
}

export function githubPrsForViews(db: SessionDb, folders: string[]): Map<string, Record<string, unknown>> {
  return new Map(decode<[string, Record<string, unknown>]>(checked(storeNative<Native>().spGithubPrsForViews(db, [JSON.stringify(folders)]))));
}

export function insertGithubCheckEvent(db: SessionDb, state: PlacesState, id: string, value: Record<string, unknown>): boolean {
  delete state.unseenFailEvents;
  return checked(storeNative<Native>().spInsertGithubCheckEvent(db, [id, JSON.stringify(value)])).value > 0;
}

export function updateGithubCheckEvent(db: SessionDb, state: PlacesState, id: string, value: Record<string, unknown>): void {
  delete state.unseenFailEvents;
  checked(storeNative<Native>().spUpdateGithubCheckEvent(db, [JSON.stringify(value), id]));
}

export function listGithubCheckEvents(db: SessionDb, state: PlacesState, filter: { prId: string } | { unseenFailFor: string }): CheckEvent[] {
  if ('prId' in filter) {
    return decode<CheckEvent[]>(checked(storeNative<Native>().spListGithubCheckEvents(db, ['prId', filter.prId]))).flat();
  }
  if (!state.unseenFailEvents) {
    const groups = checked(storeNative<Native>().spListGithubCheckEvents(db, ['unseenFailFor', '']));
    state.unseenFailEvents = new Map(decode<[string, CheckEvent[]]>(groups));
  }
  return (state.unseenFailEvents.get(filter.unseenFailFor) ?? []).map(({ id, record }) => ({ id, record: { ...record } }));
}

export function saveGithubIssueLink(db: SessionDb, state: PlacesState, sessionId: string, value: Record<string, unknown>): void {
  checked(storeNative<Native>().spSaveGithubIssueLink(db, [String(Number(state.isTemporary(sessionId))), sessionId, JSON.stringify(value)]), undefined, state);
}

export function readGithubIssueLink(db: SessionDb, sessionId: string): Record<string, unknown> | undefined {
  return first(checked(storeNative<Native>().spReadGithubIssueLink(db, [sessionId])));
}

export function createFavorites(db: SessionDb) {
  const native = storeNative<Native>();
  return {
    find: (scope: FavoriteScope, owner: string, key: string) => first<string>(checked(native.spFavoriteFind(db, [scope, owner, key]))),
    count: (scope: FavoriteScope, owner: string) => first<number>(checked(native.spFavoriteCount(db, [scope, owner])))!,
    rows: (scope: FavoriteScope, owner: string) => decode<ListedFavorite>(checked(native.spFavoriteRows(db, [scope, owner]))),
    text: (id: string) => first<string | null>(checked(native.spFavoriteText(db, [id]))) ?? null,
    insert: (row: FavoriteRow) => { checked(native.spFavoriteInsert(db, [JSON.stringify(row)])); },
    remove: (scope: FavoriteScope, owner: string, key: string) => checked(native.spFavoriteRemove(db, [scope, owner, key])).value,
    seen: (id: string, key: string, mtime: number, at: number, text: string | null) =>
      checked(native.spFavoriteSeen(db, [id, key, String(mtime), String(at), JSON.stringify(text)])).value,
  };
}

// When createPathMap provides prepare, preconvert candidate paths in one native call.
function mappedPaths(result: Result, map: PathMap & { prepare?(visit: (collect: PathMap) => void): void }): string {
  const paths = decode<string>(checked(result));
  map.prepare?.(collect => paths.forEach(collect));
  return JSON.stringify(paths.map(path => {
    const next = map(path);
    return [path, next, favoritePathKey(next)];
  }));
}

export function relocateFavorites(db: SessionDb, map: PathMap): number {
  const native = storeNative<Native>();
  return checked(native.spRenameFavorites(db, [mappedPaths(native.spFavoritePaths(db, []), map)])).value;
}

export function relocateRows(db: SessionDb, state: PlacesState, input: RelocateRowsInput): void {
  const native = storeNative<Native>();
  const sessions = input.sessions.filter(session => !state.isTemporary(session.id) && !state.removed.has(session.id));
  const ids = JSON.stringify(sessions.map(session => session.id));
  const paths = mappedPaths(native.spRelocationPaths(db, [input.projectId, ids]), input.map);
  let args: string[] | undefined;
  const staged: string[] = [];
  const delegationIds: string[] = [];
  let keep = false;
  try {
    for (const session of input.sessions) {
      const changes = new Map<string, string>();
      visitDelegationPaths(session, name => {
        const value = input.map(name);
        if (name !== value) changes.set(name, value);
      });
      if (!changes.size) continue;
      putDelegationPaths(db, session.id, [...changes].map(([name, value]) => ({ name, value })), false);
      delegationIds.push(session.id);
    }
    for (const [id, queue] of input.queues) {
      putLive(db, id, { queue });
      staged.push(id);
    }
    unlink(db, state, sessions, rows => {
      const result = native.spRelocateProject(db, args ??= [paths, input.projectId, projectRecord(input.project),
        JSON.stringify(input.folders), JSON.stringify(input.worktrees), ids, JSON.stringify(input.settingsRuleTargets ?? null)], ...rows.sessionValues());
      if (result.code === 0) {
        keep = true;
        for (const id of staged) settleLive(db, id, true);
      }
      return result;
    });
  } finally {
    for (const id of delegationIds) settleDelegations(db, id, keep);
    if (!keep) for (const id of staged) settleLive(db, id, false);
  }
}
