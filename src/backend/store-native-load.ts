import { loadCheckpointWrite } from './delegation-state';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { liveCall, loadGuard, putLive, settleLive, type LiveFields } from './store-live';
import { delegationsOf, touchBudget, touchLive } from './live-copies';
import { TURN_WINDOW, type Session, type Turn, type SessionFolder } from '../shared/contracts';
import { PANES_MAX } from '../shared/session-run';
import { wire, WireError } from '../shared/i18n/wire';
import { splitReply } from '../logic/reply-blocks';
import { RECOVERY_REBOOT_MS } from './recovery-postpone';
import { RECOVERY_WORK_KINDS } from './recovery-turn';
import { leaveTurnsUnread, unreadFacts, type TurnFacts } from './turn-facts';
import { DEFERRED_DETAIL_KEY, type DeferredDetail, lazyReply, withReply, deferredOf, markDeferred } from './turn-detail';
import type { DelegationTextRecord } from './store-types';
import { storeNative, sqliteError, type SessionDb } from './store-native';
import { PackUnreadable, type PackReader } from './pack-reader';
import { listPacked, scratchPosition } from './store-native-pack';

interface Status { code: number; value: number; message: string }
interface Rows extends Status { cells: string[] }
/** Startup slots contain one byte buffer and six numbers per row (end offsets for ID, body, fingerprint and candidate, turn position and flag). Value 1 means all requests finished. */
interface Boot extends Status { data: Buffer; ends: number[] }
interface Native {
  swSetWritten(db: SessionDb, id: string, prints: string[]): void;
  swDropWritten(db: SessionDb, id: string): void;
  swReadWritten(db: SessionDb, id: string): string[];
  swPatchWritten(db: SessionDb, id: string, positions: number[], prints: string[]): void;
  slHeads(db: SessionDb): Rows;
  slHead(db: SessionDb, a: string): Rows;
  slStats(db: SessionDb, a: string): Rows;
  stSizes(db: SessionDb): Rows;
  slStartup(db: SessionDb, a: string, retained: number): Boot;
  slDelegations(db: SessionDb, a: string, refs: string, review: boolean): Rows;
  slCompactions(db: SessionDb, a: string): Rows;
  slReplies(db: SessionDb, a: string, b: string): Rows;
  slDetails(db: SessionDb, a: string, b: string): Rows;
  slDetailsById(db: SessionDb, a: string, b: string): Rows;
  slRange(db: SessionDb, a: string, b: string): Rows;
  sxTurns(db: SessionDb, a: string, b: string): Rows;
  slDelivery(db: SessionDb, a: string, b: string): Rows;
  slDelegationText(db: SessionDb, a: string, b: string): Rows;
  slDelegationTask(db: SessionDb, a: string, b: string): Rows;
  slDelegationTasks(db: SessionDb, a: string): Rows;
  slDeliveryTexts(db: SessionDb, a: string): Rows;
  slFill(db: SessionDb, a: string, b: string): Rows;
  slViewRange(db: SessionDb, a: string, b: string): Rows;
  slLazy(db: SessionDb, a: string, b: string): Rows;
  slBootReviews(db: SessionDb, session: string, a: string): Rows;
  slBoot(db: SessionDb, a: string): Rows;
  slReadRecord(db: SessionDb, kind: string, value: string): Status;
  slOutcomeFiles(db: SessionDb, names: string): Rows;
  slOutcome(db: SessionDb, a: string, b: string): Rows;
  slRecover(db: SessionDb, a: string, b: string): Rows;
  slMayResume(sent: boolean, turnId: boolean, endId: boolean, answered: boolean, worked: boolean): boolean;
  slReviewed(db: SessionDb): Status;
  slVersion(db: SessionDb): Status;
  slTrack(db: SessionDb, count: number): Status;
  slStop(db: SessionDb, tracking: boolean): Status;
  slSnapshot(db: SessionDb, on: boolean): Status;
  slReviewComplete(db: SessionDb): Status;
  slFlush(db: SessionDb, cells: string[], version: number, remaining: number): Status;
  slBatch(db: SessionDb, start: number, count: number): number;
  slFilledText(db: SessionDb, marked: boolean, body: string): Rows;
  slCache(db: SessionDb, reply: string, details: string, deferred: boolean, before: boolean, after: boolean): number;
  slEvict(db: SessionDb, size: number, chars: number, panes: number, window: number): boolean;
}

function decoded<T>(rows: Rows): T {
  return JSON.parse(checked(rows).cells[0]) as T;
}

function checked<T extends Status>(result: T): T {
  if (result.code === 62) JSON.parse(result.message);
  if (result.code === 61 || result.code === 62) throw new WireError(wire('wireRecords.store.sessionFormat'), FORMAT_STOP);
  if (result.code !== 0) throw sqliteError(result);
  return result;
}

// Close prepared statements within native calls. Expose neither SQL nor cursors sharing the database.
type ArrayQuery = 'slReplies' | 'slDetails' | 'slDetailsById' | 'slRange' | 'slDelivery';
export function arrayStatement(db: SessionDb, query: ArrayQuery, sessionId: string, args: readonly unknown[]): string[] {
  return checked(storeNative<Native>()[query](db, sessionId, JSON.stringify(args))).cells;
}

const FORMAT_STOP = /* i18n-keep: Original WireError diagnostic. The UI uses wireRecords.store.sessionFormat. */ '대화 기록 형식을 확인할 수 없어. 원본을 보존한 채 시작을 멈췄어.';
interface Outcome { sessionId: string; turn: Turn; threadId?: string; costTotalUsd?: number }
type RecordKind = 'folder' | 'project' | 'worktree' | 'keptFiles' | 'wOutcome' | 'tDetail';

export function recordText(db: SessionDb, kind: RecordKind, raw: string): string {
  const r = storeNative<Native>().slReadRecord(db, kind, raw);
  if (r.code === 0 || r.code === 1) return r.message;
  if (r.code === 3) JSON.parse(raw); // Propagate the original SyntaxError for corrupt files.
  switch (kind) {
    case 'folder': throw new WireError(wire('wireRecords.store.folderFormat'), '저장된 대화 폴더의 형식을 확인할 수 없어. 원본을 보존하고 시작을 멈췄어.');
    case 'project': throw new WireError(wire('wireRecords.store.projectFormat'), '저장된 프로젝트의 형식을 확인할 수 없어. 원본을 보존하고 시작을 멈췄어.');
    case 'worktree': throw new WireError(wire('wireRecords.store.worktreeRecordFormat'), '저장된 작업트리 기록의 형식을 확인할 수 없어. 원본을 보존하고 시작을 멈췄어.');
    case 'keptFiles': throw new WireError(wire('wireRecords.store.removedAttachmentFormat'), '지운 대화에서 남긴 첨부 기록의 형식을 확인할 수 없어. 원본을 보존하고 시작을 멈췄어.');
    case 'wOutcome': throw new WireError(wire('wireRecords.store.archivedResultFormat'), '보관한 결과의 형식을 확인할 수 없어. 원본을 보존하고 반영을 멈췄어.');
    case 'tDetail': throw new WireError(wire('wireRecords.store.sessionFormat'), FORMAT_STOP);
  }
}

export function archivedOutcome(db: SessionDb, raw: string): Outcome {
  return JSON.parse(recordText(db, 'wOutcome', raw));
}

export function checkpointWrite(db: SessionDb, item: Record<string, unknown>): boolean {
  const result = storeNative<Native>().slReadRecord(db, 'wCheckpointWrite', JSON.stringify(item));
  if (result.code === 1) loadCheckpointWrite(item, JSON.parse(result.message));
  return result.code === 0 || result.code === 1;
}

/** One turn as SQLite holds it, without reading the rest of the conversation. */
export function storedTurn(db: SessionDb, sessionId: string, turnId: string): Turn | undefined {
  const [, , record, detail] = arrayStatement(db, 'slDetailsById', sessionId, [turnId]);
  if (record === undefined) return;
  const turn = JSON.parse(record) as Turn;
  const { delivery, ...rest } = JSON.parse(detail) as Partial<Turn>;
  return { ...turn, ...rest, ...(turn.delivery && delivery ? { delivery: { ...turn.delivery, ...delivery } } : {}) };
}

/** The database that holds this turn in full now: the records database or the tables of a pack. Undefined when the pack cannot be read. */
export function turnSource(db: SessionDb, packs: PackReader, sessionId: string, turnId: string): SessionDb | undefined {
  if (!packs.has(sessionId)) return db;
  try {
    const position = scratchPosition(packs.turns(sessionId), sessionId, turnId);
    return packs.details(sessionId, position < 0 ? [] : [position]);
  } catch (error) {
    if (error instanceof PackUnreadable) return undefined;
    throw error;
  }
}

/** The turn SQLite holds in full, or undefined when it is absent or can still take an archived result. */
export function finishedTurn(db: SessionDb, sessionId: string, turnId: string): Turn | undefined {
  const turn = storedTurn(db, sessionId, turnId);
  return turn && turnFinished(turn.status) ? turn : undefined;
}

/** Whether a stored turn holds its result (store_turn_end.pruv). slOutcome can still replace an open one with an archived result. */
const turnFinished = (status: Turn['status']): boolean => storeNative<{ weFinished(status: string): boolean }>().weFinished(status);

/** Concatenate four fields per row (conversation, order, request ID and body). */
type Missing = string[];
export interface IndexState { indexTimer?: NodeJS.Timeout }
export interface DetailState {
  /** Archived conversations, whose turns and texts are read from their packs. */
  packs: PackReader;
  viewDetails: Map<DeferredDetail, { reply: string; activity?: Turn['activity']; approvals?: Turn['approvals']; chars: number }>;
  viewChars: number;
}

export interface LoadState extends IndexState {
  outcomeDirectory: string;
  packs: PackReader;
  /** Conversations in the trash. A packed one has its head and guard only, unless it was archived before: that one reads its turns from the pack. */
  trash: Map<string, Session>;
  /** Conversations that must take no late write. */
  removed: Set<string>;
  recoveredOutcomes: Array<{ sessionId: string; turnId: string }>;
  readFolders(): Map<string, SessionFolder>;
  readScopedRolePolicyFields(value: Record<string, unknown>): object;
  staleOutputFiles: string[];
  droppedWriteIds: string[];
  save(session: Session): void;
  saveTurn(session: Session, id: string, recovery: boolean): void;
  saveHead(session: Session, fresh: boolean): void;
}


export function stopTurnIndex(db: SessionDb, state: IndexState): void {
  const timer = state.indexTimer;
  clearTimeout(timer);
  state.indexTimer = undefined;
  checked(storeNative<Native>().slStop(db, !!timer));
}

export function scheduleTurnIndex(db: SessionDb, missing: Missing, version: number, state: IndexState): void {
  const native = storeNative<Native>();
  const count = missing.length / 4;
  let start = 0;
  function arm(delay: number) {
    if (delay) state.indexTimer = setTimeout(flush, delay).unref();
    else stopTurnIndex(db, state);
  }
  function flush() {
    try {
      const end = native.slBatch(db, start, count);
      const cells = missing.slice(start * 4, end * 4);
      start = end;
      arm(checked(native.slFlush(db, cells, version, count - end)).value);
    } catch (error) {
      stopTurnIndex(db, state);
      console.warn('Lair startup index deferred', error);
    }
  }
  try { arm(checked(native.slTrack(db, count)).value); }
  catch (error) {
    checked(native.slStop(db, true));
    console.warn('Lair startup index deferred', error);
  }
}

export function turnDataVersion(db: SessionDb): number {
  return checked(storeNative<Native>().slVersion(db)).value;
}

interface ReviewSource { keys: string[]; originalCount?: number }
function grouped(rows: Rows, state: LoadState) {
  const { cells, message } = checked(rows);
  const sources: ReviewSource[] = [];
  for (const line of cells.pop()!.split('\n')) {
    if (!line) continue;
    const note = JSON.parse(line);
    if ('keys' in note) sources.push(note);
    else if ('staleOutputFile' in note) state.staleOutputFiles.push(note.staleOutputFile);
    else state.droppedWriteIds.push(note.droppedWriteId);
  }
  return { records: JSON.parse(message), sources };
}

interface BootRow { position: number; id: string | null; marks: number }
const LAZY = 1, MARKED = 2, ACTIVE = 4, NO_ID = 8;
interface BootHead { id: string; valid: number; delegated: number; compacted: number; review: number; keys: string[][] }
const SESSION_ID_LENGTH = 36; // Result files are named <conversation id>-<turn id>.json.
const NO_ROWS: ReturnType<typeof grouped> = { records: {}, sources: [] };
type Save = 'all' | 'turn' | 'head' | 'none';
type Loaded = Session & LiveFields;

function persist(db: SessionDb, state: LoadState, session: Loaded, save: Save, id: string) {
  const actions = {
    all: () => state.save(session), turn: () => state.saveTurn(session, id, true),
    head: () => state.saveHead(session, false), none: () => {},
  };
  const { id: sessionId, queue, childResults, recovery } = session;
  putLive(db, sessionId, { queue, childResults, recovery });
  let keep = false;
  try {
    actions[save]();
    keep = true;
  } finally {
    settleLive(db, sessionId, keep);
  }
}

/** Rows of one conversation as read from the database, before the turns become part of a session. */
interface StoredTurns { turns: Turn[]; meta: BootRow[]; prints: string[]; lazy: Set<number>; calm: boolean; changes: string }

const NO_TURNS: StoredTurns = { turns: [], meta: [], prints: [], lazy: new Set(), calm: true, changes: '' };

/** Add the turns that still need a startup index row to `missing`, within the candidate limit already used up by `retained`. */
function readTurnRows(db: SessionDb, id: string, missing: Missing, retained: number): StoredTurns {
  const rows = checked(storeNative<Native>().slStartup(db, id, retained));
  const stored: StoredTurns = { turns: [], meta: [], prints: [], lazy: new Set(), calm: !!rows.value, changes: rows.message };
  const { data, ends } = rows;
  let from = 0;
  const cell = (end: number) => { const text = data.toString('utf8', from, end); from = end; return text; };
  for (let i = 0; i < ends.length; i += 6) {
    const turnId = cell(ends[i]), body = cell(ends[i + 1]), position = ends[i + 4], marks = ends[i + 5];
    if (position !== stored.turns.length) throw new WireError(wire('wireRecords.store.sessionFormat'), FORMAT_STOP);
    stored.meta.push({ position, id: marks & NO_ID ? null : turnId, marks });
    stored.turns.push(JSON.parse(body));
    stored.prints.push(cell(ends[i + 2]));
    // "=" means the candidate has the same raw text as the body field.
    const candidate = cell(ends[i + 3]);
    if (candidate) missing.push(id, String(position), turnId, candidate === '=' ? body : candidate);
    if (marks & LAZY) stored.lazy.add(position);
  }
  return stored;
}

function attachTurnRows(db: SessionDb, state: LoadState, session: Pick<Session, 'id' | 'turns'>, stored: StoredTurns): void {
  for (const item of stored.meta) if (item.marks & MARKED) markDeferred(session.turns[item.position], session.id, item.id!, item.position);
  deferReplies(db, session, stored.lazy, state.packs);
  storeNative<Native>().swSetWritten(db, session.id, stored.prints);
}

/** The database that holds the turns of this conversation now. It changes while they are in memory when the conversation is archived or comes back. */
const turnsDb = (db: SessionDb, packs: PackReader | undefined, id: string): SessionDb => packs?.has(id) ? packs.turns(id) : db;

/** Read the turns of a conversation that startup left in the database, or that are in a pack. Nothing in it was running. */
function readLater(db: SessionDb, state: LoadState, id: string): Turn[] {
  const missing: Missing = [];
  const archived = state.packs.has(id);
  const stored = readTurnRows(turnsDb(db, state.packs, id), id, missing, 0);
  const session = { id, turns: stored.turns };
  attachTurnRows(db, state, session, stored);
  if (!stored.calm) applyTurnPatches(session.turns, recoveryOf(db, { turns: session.turns }, {}).turns);
  // Startup clears a stored save error from the turns it reads. These turns were left unread then.
  for (const turn of session.turns) if (turn.persistenceError) delete turn.persistenceError;
  reserveResolvedAt(session.turns);
  // The startup index is for rows of the database. An archived conversation has none.
  if (missing.length && !archived && !state.indexTimer) scheduleTurnIndex(db, missing, turnDataVersion(db), state);
  return session.turns;
}

/** Undefined when the turns are in a pack that cannot be read now. The reader keeps the reason. */
function readUnread(db: SessionDb, state: LoadState, id: string): Turn[] | undefined {
  try { return readLater(db, state, id); }
  catch (error) {
    if (!state.packs.has(id)) throw error;
    state.packs.failed(id, error);
    return undefined;
  }
}

/** The last turn from the end of a pack, without unpacking the rest. Undefined when the turns are in the database. */
function readLastPacked(state: LoadState, id: string, count: number): { turn: Turn | undefined } | undefined {
  const { packs } = state;
  if (!packs.has(id)) return undefined;
  if (packs.problem(id)) return { turn: undefined };
  try {
    const { cells } = checked(storeNative<Native>().sxTurns(packs.slice(id, count - 1), id, JSON.stringify([count - 1, 1])));
    return { turn: JSON.parse(cells[2]) as Turn };
  } catch (error) {
    packs.failed(id, error);
    return { turn: undefined };
  } finally { packs.sliceDone(); }
}

interface StoredFacts { facts: TurnFacts; delegations: number }
function storedFacts(db: SessionDb, id = ''): Map<string, StoredFacts> {
  const { cells } = checked(storeNative<Native>().slStats(db, id));
  const found = new Map<string, StoredFacts>();
  for (let i = 0; i < cells.length; i += 2) {
    const [count, open, unknown, replies, scheduled, last, ended, tail, usage, delegations] = JSON.parse(cells[i + 1]);
    const point = ([id, status, at]: [string, Turn['status'], string]) => ({ id, status, at });
    found.set(cells[i], { delegations, facts: {
      count, open, unknown, replies, scheduled, usage, asks: tail?.asks ?? 0, waits: tail?.waits ?? 0,
      ...(last ? { last: point(last) } : {}), ...(ended ? { ended: point(ended) } : {}),
      ...(tail?.from ? { from: tail.from } : {}), ...(tail?.children ? { children: tail.children } : {}),
    } });
  }
  return found;
}

/** Bytes of every stored conversation: its rows and the attachments copied for it. Reads the stored totals only. */
export function sessionSizes(db: SessionDb): Map<string, number> {
  return new Map(decoded<Array<[string, number]>>(storeNative<Native>().stSizes(db)));
}

/** The delegation list drops old rows only above this count, and needs the turns to choose them. */
const DELEGATIONS_KEPT = 50;

/** Whether startup can load this conversation without its turns. Only such a conversation can be archived. */
export function loadsWithoutTurns(db: SessionDb, id: string): boolean {
  const stat = storedFacts(db, id).get(id);
  return !!stat && stat.facts.count > 0 && !stat.facts.open && stat.delegations <= DELEGATIONS_KEPT;
}

/** Let the next access read the turns, whatever this object holds as its turns now. */
export function leaveUnread(db: SessionDb, state: LoadState, session: Session): void {
  const { id } = session;
  const stat = storedFacts(db, id).get(id);
  if (stat) leaveTurnsUnread(session, stat.facts, () => readUnread(db, state, id), () => storeNative<Native>().swDropWritten(db, id), () => readLastPacked(state, id, stat.facts.count));
}

/** Fingerprints of released turns that something still holds. */
const releasedPrints = new WeakMap<Turn, string>();

/**
 * Leave the turns of a loaded conversation in the database, or in its pack, again. The caller has checked that they equal the stored rows.
 * Code may still hold the array or a turn, so the next read hands back whatever is still alive instead of a second copy.
 */
export function leaveStoredTurns(db: SessionDb, state: LoadState, session: Session): boolean {
  const { id, turns } = session;
  const stat = storedFacts(db, id).get(id);
  if (!stat || stat.facts.open || stat.facts.count !== turns.length || stat.delegations > DELEGATIONS_KEPT) return false;
  const prints = storeNative<Native>().swReadWritten(db, id);
  const list = new WeakRef(turns);
  const held = turns.map((turn, i) => { releasedPrints.set(turn, prints[i]); return new WeakRef(turn); });
  leaveTurnsUnread(session, stat.facts, () => {
    const fresh = readUnread(db, state, id);
    if (!fresh) return undefined;
    const positions: number[] = [], kept: string[] = [];
    held.forEach((ref, i) => {
      const turn = ref.deref();
      if (!turn) return;
      fresh[i] = turn;
      positions.push(i);
      kept.push(releasedPrints.get(turn)!);
    });
    if (positions.length) storeNative<Native>().swPatchWritten(db, id, positions, kept);
    return list.deref() ?? fresh;
  }, () => storeNative<Native>().swDropWritten(db, id), () => readLastPacked(state, id, stat.facts.count));
  storeNative<Native>().swDropWritten(db, id);
  state.packs.release(id);
  return true;
}

/**
 * Load every conversation. Those in the trash go to `state.trash` instead of the result. Archived ones are loaded with their turns unread.
 * With `only`, load that one conversation again after its rows came back from a pack.
 */
export function load(db: SessionDb, resumeAfterCrash = false, state: LoadState, only?: string): Map<string, Session> {
  const native = storeNative<Native>();
  const folders = state.readFolders();
  const sessions = new Map<string, Loaded>();
  const partial = new Set<string>();
  const repaired = new Set<string>();
  // Recovery has nothing to change in conversations without unfinished requests, queued requests or compaction records.
  const calm = new Set<string>();
  const repair = !checked(native.slReviewed(db)).value;
  if (!only) stopTurnIndex(db, state);
  const version = turnDataVersion(db);
  const missing: Missing = [];
  let retained = 0;
  const rows = only ? [] : listPacked(db);
  for (const row of rows) state.packs.put(row);
  const trashed = new Map(rows.filter(row => row.state === 'trashed').map(row => [row.sessionId, row] as const));
  const files = readdirSync(state.outcomeDirectory);
  const archived = new Set(files.map(name => name.slice(0, SESSION_ID_LENGTH)));
  // Keep only IDs in the full list. Release raw text and comparison arrays after reading each conversation.
  checked(native.slSnapshot(db, true));
  try {
    const stats = storedFacts(db, only);
    for (const id of only ? [only] : checked(native.slHeads(db)).cells) {
      touchLive(id);
      touchBudget(id);
      const [header, record] = checked(native.slHead(db, id)).cells;
      const head: BootHead = JSON.parse(header);
      if (!head.valid) throw new WireError(wire('wireRecords.store.sessionFormat'), FORMAT_STOP);
      const { head: value } = JSON.parse(record) as { head: Record<string, unknown> };
      const { rolePolicy, rolePolicyState, rolePolicyRaw, delegations: _delegations, budget: _budget, ...fields } = value;
      const packed = trashed.get(id);
      const inPack = state.packs.has(id);
      if (packed?.location && !inPack) {
        // The rows are in the pack. Reading or recovering this conversation here would look like an empty one.
        const { queue, recovery, childResults, ...rest } = fields;
        loadGuard(db, id, packed.tables?.guard);
        state.trash.set(id, { ...rest, ...state.readScopedRolePolicyFields({ id, rolePolicy }), turns: [] } as unknown as Session);
        state.removed.add(id);
        continue;
      }
      // Its folder may have been deleted meanwhile. That must not stop the start.
      if ((packed || only) && fields.folderId !== undefined && !folders.has(fields.folderId as string)) delete fields.folderId;
      const compacted = head.compacted ? grouped(native.slCompactions(db, id), state) : NO_ROWS;
      const stat = stats.get(id);
      // An archived conversation had nothing open, and its turns are not in the database.
      const later = !!stat && (inPack || (!stat.facts.open && stat.delegations <= DELEGATIONS_KEPT && !head.review && !archived.has(id)
        && !(fields as LiveFields).queue?.length && !(compacted.records as Partial<Session>).compactions?.some(item => item.status === 'running')));
      const measured = missing.length;
      const stored = later ? NO_TURNS : readTurnRows(db, id, missing, retained);
      for (let i = measured + 3; i < missing.length; i += 4) retained += missing[i].length;
      const { turns, meta } = stored;
      const session = { ...fields, ...state.readScopedRolePolicyFields({ id, rolePolicy }), turns } as Loaded;
      const refs = () => [...(session.queue?.flatMap(entry => entry.delivery ?? []) ?? []),
        ...turns.flatMap(turn => turn.steers?.flatMap(steer => steer.delivery ?? []) ?? [])];
      const delegated = head.delegated ? grouped(liveCall(id, () => native.slDelegations(db, id, JSON.stringify(refs()), !!head.review)), state) : NO_ROWS;
      Object.assign(session, compacted.records);
      if (head.review && !inPack) {
        const review = decoded<{ restore: [string, string][]; keep: number[] }>(liveCall(id, () => native.slBootReviews(db, id, JSON.stringify({
          queue: session.queue?.map((entry, index) => ({
            keys: head.keys[index], text: entry.text, state: entry.state, delivery: entry.delivery,
            created: Date.parse(entry.createdAt), budget: entry.budget?.budgetId, reason: entry.heldReasonI18n?.key,
          })),
          children: session.childResults?.map(child => child.id),
          turns: session.turns.map(({ status, steers }) => ({ status, steers: steers?.map(steer => ({ status: steer.status, delivery: steer.delivery })) })),
          delegations: delegationsOf(session)?.map((item, index) => {
            return {
              id: item.id, mode: item.mode, status: item.status, review: item.applyReview, budget: item.budgetId,
              ...delegated.sources[index],
              completed: Date.parse(item.completedAt ?? ''), ops: !!item.write?.ops?.length, outcome: !!item.write?.outcome,
              apply: item.mainApply && { ...item.mainApply, at: Date.parse(item.mainApply.at) },
              attempts: item.delivery?.attempts.map(a => ({ state: a.state, turnId: a.turnId, at: Date.parse(a.at), extra: a.extra })),
              writes: item.write?.attempts.map(a => ({ index: a.index, status: a.status, place: !!a.place, files: a.files?.length,
                blocked: !!a.blocked, reapFailed: !!a.reapFailed, filesError: !!a.filesError, unknown: !!a.resultUnknown })),
            };
          }),
        }))));
        if (review.restore.length) {
          if (review.keep.length) session.queue = review.keep.map(index => session.queue![index]);
          else delete session.queue;
          repaired.add(id);
        }
      }
      if (later || (stored.calm && !session.queue && !session.compactions && !repaired.has(id))) calm.add(id);
      if (!calm.has(id) || (session.folderId !== undefined && !folders.has(session.folderId))) {
        const boot = decoded<{ missing: number; compare: number }>(native.slBoot(db, JSON.stringify({
          changes: stored.changes, folder: session.folderId, exists: folders.has(session.folderId!),
          turns: session.turns.map((turn, i) => ({ id: turn.id, stored: meta[i].id, active: meta[i].marks & ACTIVE ? 1 : 0 })),
          queue: session.queue?.map(({ state }) => ({ state })),
          compactions: session.compactions?.map(({ status }) => ({ status })),
        })));
        if (boot.missing) throw new WireError(wire('wireRecords.store.sessionFolderMissing'), '대화에 연결된 분류 폴더가 없어. 원본을 보존하고 시작을 멈췄어.');
        if (boot.compare) partial.add(id);
      }
      if (later) leaveTurnsUnread(session, stat.facts, () => readUnread(db, state, id), () => storeNative<Native>().swDropWritten(db, id), () => readLastPacked(state, id, stat.facts.count));
      else attachTurnRows(db, state, session, stored);
      sessions.set(id, session);
    }
  } finally {
    checked(native.slSnapshot(db, false));
  }
  if (!only || (missing.length && !state.indexTimer)) scheduleTurnIndex(db, missing, version, state);
  // Outcome files can remain after their result is stored. Only a request that is still open can take one.
  const open = new Set<string>();
  for (const session of sessions.values()) {
    if (unreadFacts(session)) continue;
    const seen = new Set<string>();
    for (const turn of session.turns) {
      if (!seen.has(turn.id) && !turnFinished(turn.status)) open.add(`${session.id}-${turn.id}.json`);
      seen.add(turn.id);
    }
  }
  for (const cell of checked(native.slOutcomeFiles(db, JSON.stringify(files))).cells) {
    const [name, valid] = JSON.parse(cell) as [string, number];
    if (!valid) {
      console.warn(`Lair store skipped a non-app file in outcomes: ${JSON.stringify(name)}`);
      continue;
    }
    if (!open.has(name)) continue;
    const outcome = archivedOutcome(db, readFileSync(join(state.outcomeDirectory, name), 'utf8'));
    const session = sessions.get(outcome.sessionId);
    const byId = new Map<string, Turn[]>();
    const turns = session?.turns.map(turn => {
      const group = byId.get(turn.id);
      if (group) group.push(turn);
      else byId.set(turn.id, [turn]);
      return { id: turn.id, status: turn.status };
    });
    const result = decoded<{ invalid: number; mismatch: number; apply: number; position: number;
      head: Partial<Session>; save: Save }>(native.slOutcome(db, JSON.stringify(outcome), JSON.stringify({
      originals: byId.get(outcome.turn.id)?.map(original => ({
        attemptId: original.attemptId, prompt: original.prompt, createdAt: original.createdAt,
        engineTurnId: original.engineTurnId, execution: original.execution, attachments: original.attachments,
      })),
      name, partial: partial.has(outcome.sessionId), engine: session?.engine, engineThreads: session?.engineThreads,
      turns,
      completed: Date.parse(outcome.turn.completedAt ?? ''), updated: Date.parse(session?.updatedAt ?? ''),
    })));
    if (result.invalid) throw new WireError(wire('wireRecords.store.resultRequestIdMismatch'), '결과 보관 파일과 내부 요청 번호가 달라. 원본을 보존하고 반영을 멈췄어.');
    if (result.mismatch) throw new WireError(wire('wireRecords.store.archivedResultMismatch'), '보관한 결과와 원래 요청의 내용이 달라. 기존 기록을 보존하고 반영을 멈췄어.');
    if (!session || !result.apply) continue;
    session.turns[result.position] = structuredClone(outcome.turn);
    state.recoveredOutcomes.push({ sessionId: session.id, turnId: outcome.turn.id });
    calm.delete(session.id);
    Object.assign(session, result.head);
    persist(db, state, session, result.save, outcome.turn.id);
  }
  for (const session of sessions.values()) {
    if (unreadFacts(session)) continue;
    if (!calm.has(session.id)) {
      const result = recoveryOf(db, session, { partial: partial.has(session.id), repaired: repaired.has(session.id), resume: resumeAfterCrash });
      if (result.head.recovery) session.recovery = result.head.recovery;
      applyTurnPatches(session.turns, result.turns);
      for (const item of result.held) (session.queue ??= []).push({ id: randomUUID(), ...item });
      for (const [i, entry] of result.queue) session.queue![i] = entry;
      for (const [i, patch] of result.compactions) Object.assign(session.compactions![i], patch);
      persist(db, state, session, result.save, result.id);
    }
    reserveResolvedAt(session.turns);
  }
  for (const session of sessions.values()) {
    delete session.queue;
    delete session.recovery;
    delete session.childResults;
    touchLive(session.id);
  }
  if (repair && !only) checked(native.slReviewComplete(db));
  for (const id of trashed.keys()) {
    const session = sessions.get(id);
    if (!session) continue;
    sessions.delete(id);
    state.trash.set(id, session);
    state.removed.add(id);
  }
  return sessions;
}

function recoveryOf(db: SessionDb, session: Pick<Session, 'turns'> & Partial<Loaded>, flags: { partial?: boolean; repaired?: boolean; resume?: boolean }): Recovery {
  const tail = session.turns.at(-1);
  // Avoid triggering lazy accessors on completed requests.
  const reply: string | undefined = tail && Object.getOwnPropertyDescriptor(tail, 'reply')?.value;
  const resume = !!flags.resume && !!tail && storeNative<Native>().slMayResume(tail.dispatch === 'sent',
    !!tail.engineTurnId, !!tail.engineEndId, /\S/.test(reply ?? ''), !!tail.activity?.some(({ kind }) => RECOVERY_WORK_KINDS.has(kind)));
  return decoded<Recovery>(storeNative<Native>().slRecover(db, JSON.stringify({
    partial: !!flags.partial, repaired: !!flags.repaired, resume,
    temporary: !!session.temporary, reserved: !!session.recovery, engineThreads: session.engineThreads,
    uuid: randomUUID(), delayMs: RECOVERY_REBOOT_MS,
    tail: tail && {
      engine: tail.execution?.engine, model: tail.execution?.model, account: tail.execution?.account?.id,
      persistenceError: !!tail.persistenceError, copied: !!tail.copiedFrom, imported: !!tail.imported,
      delivery: !!tail.delivery, chain: tail.recovery,
    },
    turns: session.turns.map(({ id, status, dispatch, approvals, steers, completedAt }) => ({
      id, status, dispatch, completedAt, approvals: approvals?.map(({ status }) => ({ status })),
      steers: steers?.map(({ status, delivery }) => ({ status, delivery })),
    })),
    queue: session.queue, compactions: session.compactions?.map(({ status, completedAt }) => ({ status, completedAt })),
    delegations: (session.id ? delegationsOf({ id: session.id }) : undefined)?.map(({ id, status, deliveredTurnId }) => ({ id, status, deliveredTurnId })),
  }), new Date().toISOString()));
}

function applyTurnPatches(turns: Turn[], patches: Recovery['turns']): void {
  for (const item of patches) {
    const turn = turns[item.at];
    for (const [i, patch] of item.approvals) Object.assign(turn.approvals![i], patch);
    for (const [i, patch] of item.steers) Object.assign(turn.steers![i], patch);
    Object.assign(turn, item.patch);
    if (item.split) turn.reply = splitReply(turn.reply).body;
  }
}

/** Reserve an empty field now. Adding a verification timestamp later would change object shape and deoptimize V8 state calculations scanning all turns. Omitted from serialization. */
function reserveResolvedAt(turns: Turn[]): void {
  for (const turn of turns) if (turn.status === 'unknown') turn.unknownResolvedAt ??= undefined;
}

type QueueEntry = NonNullable<LiveFields['queue']>[number];
type Patches = [number, Record<string, unknown>][];
interface Recovery {
  head: Pick<LiveFields, 'recovery'>;
  save: Save; id: string; held: Omit<QueueEntry, 'id'>[]; queue: [number, QueueEntry][]; compactions: Patches;
  turns: { at: number; approvals: Patches; steers: Patches; split: number; patch: Partial<Turn> }[];
}

/** Pending list for one conversation with deferred replies. Positions reflect startup or cloning. `source` is where the turns are at the time of the read. */
interface ReplyGroup { db: SessionDb; source(): SessionDb; sessionId: string; last: number; waiting: Map<number, Turn>; replies: Map<number, KeptReply> }
/** A reply that was read. It points at its own list only, so keeping it recent does not keep the turns. */
interface KeptReply { text: string; position: number; list: Map<number, KeptReply> }
interface RecentReplies { kept: Set<KeptReply>; chars: number }
const recentReplies = new WeakMap<SessionDb, RecentReplies>();

/** Keep recently read replies up to the size limit of the view cache. An evicted reply is read from the database again. */
function keepReplies(db: SessionDb, added: readonly KeptReply[]): void {
  let recent = recentReplies.get(db);
  if (!recent) recentReplies.set(db, recent = { kept: new Set(), chars: 0 });
  for (const item of added) {
    recent.kept.add(item);
    recent.chars += item.text.length;
  }
  const native = storeNative<Native>();
  // The replies just read stay even above the limit. Dropping them would read the same window again for every turn in it.
  while (recent.kept.size > added.length && native.slEvict(db, 0, recent.chars, PANES_MAX, TURN_WINDOW)) dropReply(recent, recent.kept.values().next().value!);
}

function dropReply(recent: RecentReplies, item: KeptReply): void {
  if (!recent.kept.delete(item)) return;
  recent.chars -= item.text.length;
  item.list.delete(item.position);
}

const REPLY_GROUP = Symbol('replyGroup');

// Share accessors across turns. Per-turn accessors force all V8 turn objects into slow dictionary mode.
// A marker references the pending list. Shallow copies carrying it read from the same list.
const REPLY_ACCESSOR: PropertyDescriptor & ThisType<Turn> = {
  enumerable: true, configurable: true,
  get() {
    const mark = deferredOf(this)!;
    const group = replyGroup(mark)!;
    const { db, sessionId, last, waiting, replies } = group;
    const { position } = mark;
    // Read-only replies still match the source. Exclude them from comparisons during subsequent full saves too.
    const read = replies.get(position);
    if (read) {
      const kept = recentReplies.get(db)?.kept;
      if (kept?.delete(read)) kept.add(read);
      return read.text;
    }
    // Avoid fetching earlier bodies for each conversation when a remote list reads only the last reply.
    const rows = checked(storeNative<Native>().slLazy(group.source(), sessionId,JSON.stringify({ last, size: TURN_WINDOW, position })));
    const added: KeptReply[] = [];
    for (const cell of rows.cells) {
      const [at, id, reply] = JSON.parse(cell) as [number, string, string | null];
      const target = waiting.get(at);
      if (!target || replies.has(at) || deferredOf(target)?.turnId !== id) continue;
      if (typeof reply !== 'string') throw new WireError(wire('wireRecords.store.sessionFormat'), FORMAT_STOP);
      const item = { text: reply, position: at, list: replies };
      replies.set(at, item);
      added.push(item);
    }
    const reply = replies.get(position)?.text;
    keepReplies(db, added);
    if (reply === undefined) throw new WireError(wire('wireRecords.store.sessionFormat'), FORMAT_STOP);
    return reply;
  },
  set(reply: string) {
    const mark = deferredOf(this);
    const group = mark && replyGroup(mark);
    if (group?.waiting.get(mark!.position) === this) {
      group.waiting.delete(mark!.position);
      const read = group.replies.get(mark!.position);
      const recent = recentReplies.get(group.db);
      if (read && recent) dropReply(recent, read);
    }
    Object.defineProperty(this, 'reply', { value: reply, enumerable: true, configurable: true, writable: true });
  },
};

function replyGroup(mark: DeferredDetail): ReplyGroup | undefined {
  return (mark as DeferredDetail & { [REPLY_GROUP]?: ReplyGroup })[REPLY_GROUP];
}

/** Load marked replies on first access. Replace affected turns with fresh objects in the same key order. */
export function deferReplies(db: SessionDb, session: Pick<Session, 'id' | 'turns'>, deferred: Set<number>, packs?: PackReader): void {
  const { id } = session;
  const group: ReplyGroup = { db, source: () => turnsDb(db, packs, id), sessionId: id, last: session.turns.length - 1, waiting: new Map(), replies: new Map() };
  for (const position of deferred) {
    const source = session.turns[position] as unknown as Record<string, unknown>;
    const turn: Record<string, unknown> = {};
    for (const key in source) {
      if (key === 'reply') Object.defineProperty(turn, key, REPLY_ACCESSOR);
      else turn[key] = source[key];
    }
    if (!('reply' in source)) Object.defineProperty(turn, 'reply', REPLY_ACCESSOR);
    // Hide from comparisons, cloning and spread.
    Object.defineProperty(turn[DEFERRED_DETAIL_KEY], REPLY_GROUP, { value: group });
    group.waiting.set(position, turn as unknown as Turn);
    session.turns[position] = turn as unknown as Turn;
  }
}

export function fillDetails(db: SessionDb, state: DetailState, session: Session, turns: readonly Turn[] = session.turns): void {
  fillTurnDetails(db, state, turns, session);
}

function memory(turn: Turn) {
  const lazy = !!lazyReply(turn);
  return { turn: lazy ? withReply(turn, null) : turn, lazy };
}

// Native reads are limited to 32 MB. At most three bytes per character allows these batches to populate requests regardless of conversation length.
const FILL_CHARS = 8 * 1024 * 1024;

// Preserve database order. JavaScript manages only the lifetime of source objects and lazy accessors.
// One native call per batch handles lookup, format validation and merging. On format errors populate preceding turns before throwing.
export function fillTurnDetails(db: SessionDb, state: DetailState, turns: readonly Turn[], session?: Session): void {
  const live: Turn[] = [];
  const packed = new Map<string, Turn[]>();
  // A branch can carry marks of the conversation it was copied from, so the mark decides where the details are.
  for (const turn of turns) {
    const mark = deferredOf(turn);
    if (!mark) continue;
    if (!state.packs.has(mark.sessionId)) live.push(turn);
    else if (packed.has(mark.sessionId)) packed.get(mark.sessionId)!.push(turn);
    else packed.set(mark.sessionId, [turn]);
  }
  if (!live.length && !packed.size) return;
  const positions = new Map<Turn, number>();
  if (live.length) fillFrom(db, db, live, session, positions);
  for (const [id, part] of packed) fillFrom(db, state.packs.details(id, part.map(turn => deferredOf(turn)!.position)), part, session, positions);
}

function fillFrom(main: SessionDb, db: SessionDb, turns: readonly Turn[], session: Session | undefined, positions: Map<Turn, number>): void {
  let batch: Turn[] = [];
  let bodies: string[] = [];
  let chars = 0;
  for (const turn of turns) {
    const { turn: body, lazy } = memory(turn);
    const text = JSON.stringify({ body, lazy });
    if (batch.length && chars + text.length > FILL_CHARS) {
      fillBatch(main, db, batch, bodies, session, positions);
      batch = [];
      bodies = [];
      chars = 0;
    }
    batch.push(turn);
    bodies.push(text);
    chars += text.length;
  }
  if (batch.length) fillBatch(main, db, batch, bodies, session, positions);
}

function fillBatch(main: SessionDb, db: SessionDb, marked: readonly Turn[], bodies: readonly string[], session: Session | undefined, positions: Map<Turn, number>): void {
  const wanted = marked.map(turn => {
    const mark = deferredOf(turn)!;
    if (session && session.turns[mark.position] !== turn && !positions.size) {
      session.turns.forEach((item, i) => { if (!positions.has(item)) positions.set(item, i); });
    }
    const at = !session ? undefined : session.turns[mark.position] === turn ? mark.position : positions.get(turn) ?? -1;
    return { mark, session: session?.id, at };
  });
  const { cells, value, message } = checked(storeNative<Native>().slFill(db, JSON.stringify(wanted), `[${bodies.join(',')}]`));
  const writes: number[] = [], prints: string[] = [];
  for (let i = 0; i < cells.length; i += 4) {
    const turn = marked[Number(cells[i])];
    const write = Number(cells[i + 1]);
    const copy = JSON.parse(cells[i + 2]) as Turn;
    if (lazyReply(turn)) turn.reply = copy.reply;
    for (const key of Object.keys(turn)) Reflect.deleteProperty(turn, key);
    Object.assign(turn, copy);
    if (session && write >= 0) { writes.push(write); prints.push(cells[i + 3]); }
  }
  if (session && writes.length) storeNative<Native>().swPatchWritten(main, session.id, writes, prints);
  if (value === 3) JSON.parse(message); // Propagate the original SyntaxError for corrupt text.
  if (value !== 0) throw new WireError(wire('wireRecords.store.sessionFormat'), FORMAT_STOP);
}

export function rangeCopies(db: SessionDb, state: DetailState, turns: readonly Turn[], first: DeferredDetail): Turn[] | undefined {
  return rangeRows(db, state, turns, first)?.copies;
}

// Send only JSON.stringify-visible key names and four merge values for in-memory turns. Fill other values here using placeholders in the merged result.
// Per-turn slots contain [merged result, view cache size (-1 uses slCache), placeholder keys].
function rangeRows(db: SessionDb, state: DetailState, turns: readonly Turn[], first: DeferredDetail & { session?: string }): { copies: Turn[]; chars: number[] } | undefined {
  // The range is refused unless every mark belongs to the conversation of the first one.
  const source = !state.packs.has(first.sessionId) ? db
    : state.packs.details(first.sessionId, turns.flatMap(turn => { const mark = deferredOf(turn); return mark?.sessionId === first.sessionId ? mark.position : []; }));
  const marks = turns.map(turn => {
    const mark = deferredOf(turn);
    if (!mark) return { id: turn.id };
    const { turn: full, lazy } = memory(turn);
    const { reply, activity, approvals, delivery } = full;
    const keys = Object.keys(full).filter(key => full[key as keyof Turn] !== undefined);
    return { id: turn.id, mark, keys, body: { reply, activity, approvals, delivery }, lazy, had: !!turn.delivery };
  });
  const { cells } = checked(storeNative<Native>().slViewRange(source, JSON.stringify(marks), JSON.stringify(first)));
  if (!cells.length) return;
  const copies: Turn[] = [];
  const chars: number[] = [];
  for (let i = 0; i < cells.length; i += 3) {
    const copy = JSON.parse(cells[i]) as Record<string, unknown>;
    const turn = turns[copies.length] as unknown as Record<string, unknown>;
    for (const key of JSON.parse(cells[i + 2]) as string[]) copy[key] = turn[key];
    copies.push(copy as unknown as Turn);
    chars.push(Number(cells[i + 1]));
  }
  return { copies: copies.concat(turns.slice(copies.length)), chars };
}

/** Return copies populated only for marked turns, preserving order and unmarked objects. Leave in-memory state unchanged. */
export function filledCopies(db: SessionDb, state: DetailState, session: Session, turns: readonly Turn[]): Turn[] {
  const first = turns.length && deferredOf(turns[0]);
  if (first) {
    const address = { ...first, session: session.id };
    const copies = rangeCopies(db, state, turns, address);
    if (copies) return copies;
  }
  return singleCopies(db, state, turns);
}

function singleCopies(db: SessionDb, state: DetailState, turns: readonly Turn[]): Turn[] {
  const copies = turns.map(turn => {
    if (!deferredOf(turn)) return turn;
    const descriptor = lazyReply(turn);
    const copy = descriptor ? Object.defineProperty(withReply(turn, null), 'reply', descriptor) as unknown as Turn : { ...turn };
    if (turn.delivery) copy.delivery = { ...turn.delivery };
    return copy;
  });
  fillTurnDetails(db, state, copies);
  return copies;
}

// Attaching displayed activities, approvals and replies to originals would retain data for every viewed conversation.
// Each reply fragment rereads the same window, so cache only recent slots keyed by markers that do not retain original turns.
// Populating details for storage removes markers and automatically bypasses the cache.
/** Release cached slots for deleted conversations immediately because markers may retain groups of turns and replies. */
export function dropViewDetails(state: DetailState, sessionId: string): void {
  for (const [mark, entry] of state.viewDetails) if (mark.sessionId === sessionId) {
    state.viewDetails.delete(mark);
    state.viewChars -= entry.chars;
  }
}

/** A turn as far as memory holds it, for showing only. */
function bareCopy(turn: Turn): Turn {
  let reply: string;
  try { reply = turn.reply; }
  catch (error) {
    if (!(error instanceof PackUnreadable)) throw error;
    reply = '';
  }
  const copy = withReply(turn, reply);
  delete copy[DEFERRED_DETAIL_KEY];
  return copy as unknown as Turn;
}

/** Read-only turn to clone immediately before transmission. Skip caching delivery bodies because the UI omits them. */
export function viewTurns(db: SessionDb, state: DetailState, session: Session, turns: Turn[]): Turn[] {
  if (!turns.some(turn => deferredOf(turn))) return turns;
  const missing: Turn[] = [];
  const positions: number[] = [];
  const result = turns.map((turn, index) => {
    const mark = deferredOf(turn);
    if (!mark) return turn;
    const saved = state.viewDetails.get(mark);
    if (!saved) {
      missing.push(turn);
      positions.push(index);
      return turn;
    }
    state.viewDetails.delete(mark);
    state.viewDetails.set(mark, saved);
    // Overlay only cached replies, activity and approvals on the current turn to respect in-place updates.
    const { turn: base, lazy } = memory(turn);
    const view: Record<string, unknown> = { ...base };
    delete view[DEFERRED_DETAIL_KEY];
    if (lazy && typeof saved.reply === 'string') view.reply = saved.reply;
    if (view.activity === undefined && saved.activity !== undefined) view.activity = saved.activity;
    if (view.approvals === undefined && saved.approvals !== undefined) view.approvals = saved.approvals;
    return view as unknown as Turn;
  });
  if (!missing.length) return result;
  const first = deferredOf(missing[0]);
  let range: ReturnType<typeof rangeRows>;
  let filled: Turn[];
  try {
    range = first ? rangeRows(db, state, missing, { ...first, session: session.id }) : undefined;
    filled = range?.copies ?? singleCopies(db, state, missing);
  } catch (error) {
    if (!(error instanceof PackUnreadable)) throw error;
    // The drive went away while the conversation was open. Show what is in memory instead of failing the whole view.
    missing.forEach((turn, index) => { result[positions[index]] = bareCopy(turn); });
    return result;
  }
  // A count limit alone allows a few windows with large tool results to consume hundreds of MB.
  const native = storeNative<Native>();
  filled.forEach((copy, index) => {
    result[positions[index]] = copy;
    const original = missing[index];
    const mark = deferredOf(original);
    if (!mark) return;
    const { reply, activity, approvals } = memory(copy).turn as unknown as Turn;
    const known = range && index < range.chars.length ? range.chars[index] : -1;
    const chars = known >= 0 ? known : native.slCache(db, reply ?? '', JSON.stringify([activity, approvals]), !!deferredOf(copy), !!original.delivery, !!copy.delivery);
    if (!chars) return;
    const previous = state.viewDetails.get(mark);
    if (previous) {
      state.viewDetails.delete(mark);
      state.viewChars -= previous.chars;
    }
    state.viewDetails.set(mark, { reply, activity, approvals, chars });
    state.viewChars += chars;
    while (native.slEvict(db, state.viewDetails.size, state.viewChars, PANES_MAX, TURN_WINDOW)) {
      const [oldest, entry] = state.viewDetails.entries().next().value!;
      state.viewDetails.delete(oldest);
      state.viewChars -= entry.chars;
    }
  });
  return result;
}

export function deliveryTexts(db: SessionDb, state: DetailState, turns: readonly Turn[]): Map<string, string> {
  const live: Turn[] = [];
  const packed = new Map<string, Turn[]>();
  for (const turn of turns) {
    const mark = turn.delivery && turn.delivery.text === undefined ? deferredOf(turn) : undefined;
    if (!mark || !state.packs.has(mark.sessionId)) live.push(turn);
    else if (packed.has(mark.sessionId)) packed.get(mark.sessionId)!.push(turn);
    else packed.set(mark.sessionId, [turn]);
  }
  const read = (source: SessionDb, part: readonly Turn[]) => decoded<[string, string][]>(storeNative<Native>().slDeliveryTexts(source, JSON.stringify(
    part.map(turn => ({ id: turn.id, delivery: turn.delivery && {}, text: turn.delivery?.text, mark: deferredOf(turn) })))));
  const texts = new Map(read(db, live));
  for (const [id, part] of packed) {
    try { for (const [turnId, text] of read(state.packs.details(id, part.map(turn => deferredOf(turn)!.position)), part)) texts.set(turnId, text); }
    catch (error) { if (!(error instanceof PackUnreadable)) throw error; }
  }
  return texts;
}

/** For one-time reads such as exports, return a conversation copy populated only for marked turns without mutating memory. Return the original if unmarked. Throws when the pack of an archived conversation cannot be read: an export without its turns would look complete. */
export function withDetails(db: SessionDb, state: DetailState, session: Session): Session {
  if (state.packs.has(session.id)) state.packs.turns(session.id);
  if (!session.turns.some(turn => deferredOf(turn))) return session;
  return { ...session, turns: filledCopies(db, state, session, session.turns) };
}

/** Return serialized storage text for a populated marked turn. Throw if population fails to avoid silently erasing three fields. */
export function filledText(db: SessionDb, state: DetailState, session: Session, position: number): string {
  const turn = session.turns[position];
  fillDetails(db, state, session, [turn]);
  const result = storeNative<Native>().slFilledText(db, !!deferredOf(turn), JSON.stringify(memory(turn).turn));
  if (result.code === 5) throw new Error('Lair store refused to write a turn whose stored detail row is missing (deferred detail).');
  return checked(result).cells[0];
}


export function readDelegationText(db: SessionDb, sessionId: string, delegationId: string): DelegationTextRecord | undefined {
  const [raw] = checked(storeNative<Native>().slDelegationText(db, sessionId, delegationId)).cells;
  if (raw === undefined) return;
  try {
    return JSON.parse(raw) as DelegationTextRecord;
  } catch { return; }
}

export function readDelegationTask(db: SessionDb, sessionId: string, delegationId: string): string | undefined {
  return checked(storeNative<Native>().slDelegationTask(db, sessionId, delegationId)).cells[0];
}

export function readDelegationTasks(db: SessionDb, sessionId: string): Map<string, string> {
  return new Map(decoded<[string, string][]>(storeNative<Native>().slDelegationTasks(db, sessionId)));
}
