import { storeNative, sqliteError, type SessionDb, type StoreResult } from './store-native';
import { decode } from './store-native-settings-calls';

/** Flat rows of strings. Entries using sa_report return four strings per report. */
interface ActionRows { code: number; value: number; message: string; cells: string[] }

interface ActionNative {
  saBeginDelivery(db: SessionDb, args: string): ActionRows;
  saFinishDelivery(db: SessionDb, key: string, effect: string, sent: boolean): ActionRows;
  saExportSettings(db: SessionDb, ids: string): ActionRows;
  saJudgeGate(db: SessionDb, task: string, mode: string, day: string, cap: string, events: string[]): ActionRows;
  saActionBoot(db: SessionDb, limits: string, tasks: string[]): ActionRows;
  saPumpHead(db: SessionDb, task: string, now: string, manual: boolean, blocked: boolean, limits: string): ActionRows;
  saTaskState(db: SessionDb, task: string, day: string, detail: boolean, defaultMax: string): ActionRows;
  saRetry(db: SessionDb, args: string, expected: string, waiting: string): ActionRows;
  saResume(db: SessionDb, args: string): ActionRows;
  saIngest(db: SessionDb, limits: string, now: string, since: string, key: string, data: string, request: string, cause: string[], tasks: string[]): ActionRows;
  saWebhook(db: SessionDb, limits: string, now: string, since: string, task: string, enabled: boolean, given: string, event: string, keyMax: number, contentType: string, body: string, bodyMax: number): ActionRows;
  saCatchUp(db: SessionDb, limits: string, now: string, since: string, watchers: string, sources: string): ActionRows;
}

interface Native {
  saTrimTaskEvents(db: SessionDb, args: string): StoreResult;
  saInsertTaskEvent(db: SessionDb, args: string): StoreResult;
  saAcceptSchedule(db: SessionDb, args: string): StoreResult;
  saSaveRuns(db: SessionDb, args: string): StoreResult;
  saAddGap(db: SessionDb, args: string): StoreResult;
  saRunnerSummary(db: SessionDb, args: string): StoreResult;
  saRuns(db: SessionDb, args: string): StoreResult;
  saGaps(db: SessionDb, args: string): StoreResult;
  saLastGap(db: SessionDb, args: string): StoreResult;
  saLocalLog(db: SessionDb, args: string): StoreResult;
  saRemoveSchedule(db: SessionDb, args: string): StoreResult;
  saWebhookSecret(db: SessionDb, args: string): StoreResult;
  saSaveWebhookSecret(db: SessionDb, args: string): StoreResult;
  saRecoverJudge(db: SessionDb, args: string): StoreResult;
  saTaskEvents(db: SessionDb, args: string): StoreResult;
  saTrimConnectorDown(db: SessionDb, args: string): StoreResult;
  saAppendEffect(db: SessionDb, args: string): StoreResult;
  saUpdateEffectResult(db: SessionDb, args: string): StoreResult;
  saEffects(db: SessionDb, args: string): StoreResult;
  saSettings(db: SessionDb, args: string): StoreResult;
  saSetSettings(db: SessionDb, args: string): StoreResult;
  saRemoveAction(db: SessionDb, args: string): StoreResult;
  saOpenEvent(db: SessionDb, args: string): StoreResult;
  saInsertEvent(db: SessionDb, args: string): StoreResult;
  saUpdateEvent(db: SessionDb, args: string): StoreResult;
  saCloseEvents(db: SessionDb, args: string): StoreResult;
  saVoidJudges(db: SessionDb, args: string): StoreResult;
  saAiAccept(db: SessionDb, args: string): StoreResult;
  saAiAccepted(db: SessionDb, args: string): StoreResult;
  saRemoveActionSchedule(db: SessionDb, args: string): StoreResult;
  saAnswer(db: SessionDb, args: string): StoreResult;
  saList(db: SessionDb, args: string): StoreResult;
  saListSession(db: SessionDb, args: string): StoreResult;
  saForDelivery(db: SessionDb, args: string): StoreResult;
  saNextExpiry(db: SessionDb, args: string): StoreResult;
  saNoteCandidateExpiry(db: SessionDb, args: string): StoreResult;
  saGet(db: SessionDb, args: string): StoreResult;
  saUsage(db: SessionDb, args: string): StoreResult;
  saProjectIdsWithMemory(db: SessionDb, args: string): StoreResult;
  saLogs(db: SessionDb, args: string): StoreResult;
  saRevision(db: SessionDb, args: string): StoreResult;
  saRevisions(db: SessionDb, args: string): StoreResult;
  saRevisionText(db: SessionDb, args: string): StoreResult;
  saDecision(db: SessionDb, args: string): StoreResult;
  saDecisionsFor(db: SessionDb, args: string): StoreResult;
  saAutoPending(db: SessionDb, args: string): StoreResult;
  saAutoDone(db: SessionDb, args: string): StoreResult;
  saMarkAutoDone(db: SessionDb, args: string): StoreResult;
  saFindSame(db: SessionDb, args: string, text: string): StoreResult;
  saAdd(db: SessionDb, args: string): StoreResult;
  saAddThen(db: SessionDb, args: string): StoreResult;
  saEdit(db: SessionDb, args: string): StoreResult;
  saExtend(db: SessionDb, args: string): StoreResult;
  saExpire(db: SessionDb, args: string): StoreResult;
  saMove(db: SessionDb, args: string): StoreResult;
  saSaveRules(db: SessionDb, args: string): StoreResult;
  saBranchRows(db: SessionDb, args: string): StoreResult;
  saCopySessionInside(db: SessionDb, args: string): StoreResult;
  saRemove(db: SessionDb, args: string): StoreResult;
  saPurgeSession(db: SessionDb, args: string): StoreResult;
  saPurgeOrphanSessions(db: SessionDb, args: string): StoreResult;
  saSaveCandidate(db: SessionDb, args: string): StoreResult;
  saSaveRuleCandidate(db: SessionDb, args: string): StoreResult;
  saDismissCandidate(db: SessionDb, args: string): StoreResult;
  saUndoCandidate(db: SessionDb, args: string): StoreResult;
}

function result<T>(r: StoreResult): T {
  if (r.code === 2) throw sqliteError(r);
  // Use the same localized schedule ID errors as settings saves.
  return (decode<T | null>(r) ?? undefined) as T;
}

export function autoCall<T>(db: SessionDb, entry: Exclude<keyof Native, 'saFindSame'>, args: unknown): T {
  return result<T>(storeNative<Native>()[entry](db, JSON.stringify(args)));
}

export function findSame<T>(db: SessionDb, args: unknown, text: string): T {
  return result<T>(storeNative<Native>().saFindSame(db, JSON.stringify(args), text));
}

/**
 * Outcome of one pushed event for one task. pending waits for the runner and closed has no action to run.
 * limit is present only when a chain limit stopped the event and that root had not been announced yet.
 */
export type IngestOutcome =
  | { status: 'pending' | 'closed' | 'duplicate' | 'off'; task: string }
  | { status: 'stopped'; task: string; limit?: string }
  | { status: 'error'; task: string; error: Error };

export function actionCells(call: (native: ActionNative) => ActionRows): string[] {
  const rows = call(storeNative<ActionNative>());
  if (rows.code !== 0) throw sqliteError(rows);
  return rows.cells;
}

export function ingestCall(call: (native: ActionNative) => ActionRows): IngestOutcome[] {
  const cells = actionCells(call);
  const outcomes: IngestOutcome[] = [];
  for (let i = 0; i < cells.length; i += 4) {
    const [status, task, text, value] = cells.slice(i, i + 4);
    if (status === 'error') outcomes.push({ status, task, error: sqliteError({ value: Number(value), message: text }) });
    else if (status === 'stopped') outcomes.push({ status, task, ...(text ? { limit: text } : {}) });
    else outcomes.push({ status: status as 'pending', task });
  }
  return outcomes;
}
