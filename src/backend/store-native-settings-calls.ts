import { settingsRuleValues } from './store-settings-rules';
import { storeNative, sqliteError, type SessionDb, type StoreResult } from './store-native';
import { wire, WireError } from '../shared/i18n/wire';

// Shared sg_ entry points for settings and companion modules (summaries, migration ledger and transfers). Avoid importing store.ts to prevent cycles.

interface Native {
  sgSettingsBook(values: string): object;
  sgNormalize(book: object, kind: string, raw: string): StoreResult;
  sgReplyTurns(db: SessionDb, args: string): StoreResult;
  sgReplyItems(db: SessionDb, args: string): StoreResult;
  sgReplyFind(db: SessionDb, args: string): StoreResult;
  sgReplySave(db: SessionDb, args: string): StoreResult;
  sgReplyRemove(db: SessionDb, args: string): StoreResult;
  sgReplyRemoveSession(db: SessionDb, args: string): StoreResult;
  sgReplyRowsOf(db: SessionDb, args: string): StoreResult;
  sgReplyRestoreRows(db: SessionDb, args: string): StoreResult;
  sgReplyModels(db: SessionDb, args: string): StoreResult;
  sgReplySetModels(db: SessionDb, args: string): StoreResult;
  sgInsertRun(db: SessionDb, args: string): StoreResult;
  sgFinishRun(db: SessionDb, args: string): StoreResult;
  sgInsertItem(db: SessionDb, args: string): StoreResult;
  sgCompleteItem(db: SessionDb, args: string): StoreResult;
  sgReadRun(db: SessionDb, args: string): StoreResult;
  sgListRuns(db: SessionDb, args: string): StoreResult;
  sgMovedSessionIds(db: SessionDb, args: string): StoreResult;
  sgReadItems(db: SessionDb, args: string): StoreResult;
  sgPlannedItems(db: SessionDb, args: string): StoreResult;
  sgUndoItems(db: SessionDb, args: string): StoreResult;
  sgRunningRuns(db: SessionDb, args: string): StoreResult;
  sgSetItemUndo(db: SessionDb, args: string): StoreResult;
  sgSetRunState(db: SessionDb, args: string): StoreResult;
  sgAlreadyProjects(db: SessionDb, args: string): StoreResult;
  sgReadMemoryOrigins(db: SessionDb, args: string): StoreResult;
  sgTransferReceiveNote(db: SessionDb, args: string, overwrite: boolean): StoreResult;
  sgTransferReceiveBoard(db: SessionDb, args: string, overwrite: boolean): StoreResult;
  sgTransferReceiveCard(db: SessionDb, args: string, overwrite: boolean): StoreResult;
  sgTransferReceiveSession(db: SessionDb, args: string): StoreResult;
  sgTransferOrigin(db: SessionDb, args: string): StoreResult;
  sgTransferPutOrigin(db: SessionDb, args: string): StoreResult;
  sgTransferOrigins(db: SessionDb, args: string): StoreResult;
  sgTransferReceivedTurns(db: SessionDb, args: string): StoreResult;
  sgTransferDeleteSessionOrigins(db: SessionDb, args: string): StoreResult;
  sgTransferDeleteOrigin(db: SessionDb, args: string): StoreResult;
  sgTransferPutUndo(db: SessionDb, args: string): StoreResult;
  sgTransferBackup(db: SessionDb, args: string): StoreResult;
  sgTransferUndoRows(db: SessionDb, args: string): StoreResult;
  sgTransferBackupFile(db: SessionDb, args: string): StoreResult;
  sgTransferUndoFileRows(db: SessionDb, args: string): StoreResult;
  sgTransferDeleteFileUndo(db: SessionDb, args: string): StoreResult;
  sgTransferExpiredUndo(db: SessionDb, args: string): StoreResult;
  sgTransferDeleteUndo(db: SessionDb, args: string): StoreResult;
  sgTransferDeleteUndoItem(db: SessionDb, args: string): StoreResult;
  sgTransferRestore(db: SessionDb, args: string): StoreResult;
  sgTransferWriteNote(db: SessionDb, args: string): StoreResult;
  sgTransferReplaceCard(db: SessionDb, args: string): StoreResult;
  sgReadKept(db: SessionDb, args: string): StoreResult;
  sgUpdateKept(db: SessionDb, args: string): StoreResult;
  sgReadBrowserOrigins(db: SessionDb, args: string): StoreResult;
  sgReadBrowserActionGrants(db: SessionDb, args: string): StoreResult;
  sgAddBrowserOrigin(db: SessionDb, args: string): StoreResult;
  sgAddBrowserActionGrant(db: SessionDb, args: string): StoreResult;
  sgRemoveBrowserOrigin(db: SessionDb, args: string): StoreResult;
  sgRemoveBrowserActionGrant(db: SessionDb, args: string): StoreResult;
  sgReadRemovedImports(db: SessionDb, args: string): StoreResult;
  sgAddMcpCall(db: SessionDb, args: string): StoreResult;
  sgMcpCalls(db: SessionDb, args: string): StoreResult;
  sgMcpCallExists(db: SessionDb, args: string): StoreResult;
  sgRemoveMcpCalls(db: SessionDb, args: string): StoreResult;
  sgReadWorkspace(db: SessionDb, args: string): StoreResult;
  sgSaveWorkspace(db: SessionDb, args: string): StoreResult;
  sgReadFirstRun(db: SessionDb, args: string): StoreResult;
  sgSaveFirstRun(db: SessionDb, args: string): StoreResult;
  sgReadSettings(db: SessionDb, args: string): StoreResult;
  sgSaveSettings(db: SessionDb, args: string): StoreResult;
  sgReadScheduleClock(db: SessionDb, args: string): StoreResult;
  sgSaveScheduleClock(db: SessionDb, args: string): StoreResult;
  sgWriteSettings(db: SessionDb, args: string): StoreResult;
  sgSaveLocalProviders(db: SessionDb, args: string): StoreResult;
  sgReadSchedules(db: SessionDb, args: string): StoreResult;
  sgSaveSchedule(db: SessionDb, args: string): StoreResult;
  sgRemoveSchedule(db: SessionDb, args: string): StoreResult;
}


let settingsBook: object | undefined;

export const calls = {
  normalize<T>(kind: string, value: unknown): T {
    const api = storeNative<Native>();
    settingsBook ??= api.sgSettingsBook(JSON.stringify(settingsRuleValues()));
    const result = api.sgNormalize(settingsBook, kind, JSON.stringify(value) ?? 'null');
    return result.missing ? undefined as T : decode<T>(result);
  },
  replyTurns: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReplyTurns(db, JSON.stringify(args))),
  replyItems: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReplyItems(db, JSON.stringify(args))),
  replyFind: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReplyFind(db, JSON.stringify(args))),
  replySave: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReplySave(db, JSON.stringify(args))),
  replyRemove: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReplyRemove(db, JSON.stringify(args))),
  replyRemoveSession: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReplyRemoveSession(db, JSON.stringify(args))),
  replyRowsOf: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReplyRowsOf(db, JSON.stringify(args))),
  replyRestoreRows: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReplyRestoreRows(db, JSON.stringify(args))),
  replyModels: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReplyModels(db, JSON.stringify(args))),
  replySetModels: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReplySetModels(db, JSON.stringify(args))),
  insertRun: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgInsertRun(db, JSON.stringify(args))),
  finishRun: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgFinishRun(db, JSON.stringify(args))),
  insertItem: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgInsertItem(db, JSON.stringify(args))),
  completeItem: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgCompleteItem(db, JSON.stringify(args))),
  readRun: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReadRun(db, JSON.stringify(args))),
  listRuns: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgListRuns(db, JSON.stringify(args))),
  movedSessionIds: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgMovedSessionIds(db, JSON.stringify(args))),
  readItems: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReadItems(db, JSON.stringify(args))),
  plannedItems: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgPlannedItems(db, JSON.stringify(args))),
  undoItems: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgUndoItems(db, JSON.stringify(args))),
  runningRuns: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgRunningRuns(db, JSON.stringify(args))),
  setItemUndo: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgSetItemUndo(db, JSON.stringify(args))),
  setRunState: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgSetRunState(db, JSON.stringify(args))),
  alreadyProjects: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgAlreadyProjects(db, JSON.stringify(args))),
  readMemoryOrigins: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReadMemoryOrigins(db, JSON.stringify(args))),
  transferReceiveNote: <T>(db: SessionDb, args: unknown, overwrite: boolean): T => decode<T>(storeNative<Native>().sgTransferReceiveNote(db, JSON.stringify(args), overwrite)),
  transferReceiveBoard: <T>(db: SessionDb, args: unknown, overwrite: boolean): T => decode<T>(storeNative<Native>().sgTransferReceiveBoard(db, JSON.stringify(args), overwrite)),
  transferReceiveCard: <T>(db: SessionDb, args: unknown, overwrite: boolean): T => decode<T>(storeNative<Native>().sgTransferReceiveCard(db, JSON.stringify(args), overwrite)),
  transferReceiveSession: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferReceiveSession(db, JSON.stringify(args))),
  transferOrigin: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferOrigin(db, JSON.stringify(args))),
  transferPutOrigin: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferPutOrigin(db, JSON.stringify(args))),
  transferOrigins: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferOrigins(db, JSON.stringify(args))),
  transferReceivedTurns: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferReceivedTurns(db, JSON.stringify(args))),
  transferDeleteSessionOrigins: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferDeleteSessionOrigins(db, JSON.stringify(args))),
  transferDeleteOrigin: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferDeleteOrigin(db, JSON.stringify(args))),
  transferPutUndo: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferPutUndo(db, JSON.stringify(args))),
  transferBackup: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferBackup(db, JSON.stringify(args))),
  transferUndoRows: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferUndoRows(db, JSON.stringify(args))),
  transferBackupFile: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferBackupFile(db, JSON.stringify(args))),
  transferUndoFileRows: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferUndoFileRows(db, JSON.stringify(args))),
  transferDeleteFileUndo: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferDeleteFileUndo(db, JSON.stringify(args))),
  transferExpiredUndo: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferExpiredUndo(db, JSON.stringify(args))),
  transferDeleteUndo: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferDeleteUndo(db, JSON.stringify(args))),
  transferDeleteUndoItem: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferDeleteUndoItem(db, JSON.stringify(args))),
  transferRestore: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferRestore(db, JSON.stringify(args))),
  transferWriteNote: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferWriteNote(db, JSON.stringify(args))),
  transferReplaceCard: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgTransferReplaceCard(db, JSON.stringify(args))),
  readKept: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReadKept(db, JSON.stringify(args))),
  updateKept: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgUpdateKept(db, JSON.stringify(args))),
  readBrowserOrigins: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReadBrowserOrigins(db, JSON.stringify(args))),
  readBrowserActionGrants: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReadBrowserActionGrants(db, JSON.stringify(args))),
  addBrowserOrigin: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgAddBrowserOrigin(db, JSON.stringify(args))),
  addBrowserActionGrant: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgAddBrowserActionGrant(db, JSON.stringify(args))),
  removeBrowserOrigin: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgRemoveBrowserOrigin(db, JSON.stringify(args))),
  removeBrowserActionGrant: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgRemoveBrowserActionGrant(db, JSON.stringify(args))),
  readRemovedImports: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReadRemovedImports(db, JSON.stringify(args))),
  addMcpCall: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgAddMcpCall(db, JSON.stringify(args))),
  mcpCalls: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgMcpCalls(db, JSON.stringify(args))),
  mcpCallExists: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgMcpCallExists(db, JSON.stringify(args))),
  removeMcpCalls: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgRemoveMcpCalls(db, JSON.stringify(args))),
  readWorkspace: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReadWorkspace(db, JSON.stringify(args))),
  saveWorkspace: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgSaveWorkspace(db, JSON.stringify(args))),
  readFirstRun: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReadFirstRun(db, JSON.stringify(args))),
  saveFirstRun: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgSaveFirstRun(db, JSON.stringify(args))),
  readSettings: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReadSettings(db, JSON.stringify(args))),
  saveSettings: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgSaveSettings(db, JSON.stringify(args))),
  readScheduleClock: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReadScheduleClock(db, JSON.stringify(args))),
  saveScheduleClock: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgSaveScheduleClock(db, JSON.stringify(args))),
  writeSettings: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgWriteSettings(db, JSON.stringify(args))),
  saveLocalProviders: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgSaveLocalProviders(db, JSON.stringify(args))),
  readSchedules: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgReadSchedules(db, JSON.stringify(args))),
  saveSchedule: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgSaveSchedule(db, JSON.stringify(args))),
  removeSchedule: <T>(db: SessionDb, args: unknown): T => decode<T>(storeNative<Native>().sgRemoveSchedule(db, JSON.stringify(args))),
};

export function decode<T>(r: StoreResult): T {
  if (r.code === 2) throw sqliteError(r);
  if (r.code !== 0) {
    switch (r.value) {
      case 1: throw new Error('session-missing');
      case 2: throw new Error('transfer-missing-target');
      case 3: throw new Error('transfer-invalid-kind');
      case 4: throw new WireError(wire('wireRecords.store.originInvalid'), '허용할 출처를 확인해 줘.');
      case 5: throw new Error('invalid browser origin to remove');
      case 6: throw new Error('invalid browser action grant to add');
      case 7: throw new Error('invalid browser action grant to remove');
      case 8: throw new Error('browser action kind cannot be remembered');
      case 9: throw new WireError(wire('wireRecords.store.importedSourceId'), '지운 가져온 대화의 원본 번호를 확인할 수 없어. 원본을 보존하고 시작을 멈췄어.');
      case 10: throw new TemporaryWriteError();
      case 11: throw new WireError(wire('wireRecords.store.scheduleId'), '예약 번호를 확인해 줘.');
      case 12: throw new Error('limit');
      case 13: throw new WireError(wire('wireRecords.store.removedAttachmentId'), '지운 대화에서 남긴 첨부 기록의 번호를 확인할 수 없어. 원본을 보존하고 시작을 멈췄어.');
      case 14: throw new WireError(wire('wireRecords.store.keptSessionIdInvalid'), '사본 기록의 대화 번호를 확인해 줘.');
      case 15: throw new WireError(wire('wireRecords.store.removedAttachmentFormat'), '지운 대화에서 남긴 첨부 기록의 형식을 확인할 수 없어. 원본을 보존하고 시작을 멈췄어.');
      case 16: throw new WireError(wire('wireRecords.store.workRootFormat'), '저장된 작업 루트 설정의 형식을 확인할 수 없어.');
      case 17: throw new WireError(wire('wireRecords.store.firstRunFormat'), '저장된 첫 실행 기록의 형식을 확인할 수 없어. 원본을 보존하고 시작을 멈췄어.');
      case 18: throw new WireError(wire('wireRecords.store.policyFormat'), '위임 정책의 형식이 올바르지 않아.');
      case 19: throw new WireError(wire('wireEngine.local.settingsList'), '로컬 모델 공급처 설정은 목록으로 입력해야 합니다.');
      case 20: throw new Error('저장 설정 규칙이나 입력을 읽지 못했습니다.');
      case 21: throw new WireError(wire('wireEngine.local.max8'), '로컬 모델 공급처는 최대 8개까지 등록할 수 있습니다.');
      case 22: throw new WireError(wire('wireEngine.local.idRule'), '공급처 ID는 중복 없는 영문 소문자·숫자·하이픈 1~24자로 입력하세요.');
      case 23: throw new WireError(wire('wireEngine.local.kindEnabled'), '공급처 종류와 사용 여부를 확인하세요.');
      case 24: throw new WireError(wire('wireEngine.local.addressHttp'), '공급처 주소를 올바른 HTTP 또는 HTTPS 주소로 입력하세요.');
      case 25: throw new WireError(wire('wireEngine.local.addressParts'), '공급처 주소에는 사용자 정보·경로·쿼리·조각을 넣을 수 없습니다.');
      default: throw new Error(r.message);
    }
  }
  return JSON.parse(r.message) as T;
}

export class TemporaryWriteError extends Error {
  constructor() { super('임시 대화는 저장하지 않아.'); this.name = 'TemporaryWriteError'; }
}
