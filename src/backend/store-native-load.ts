import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TURN_WINDOW, type Session, type Turn, type SessionFolder } from '../shared/contracts';
import { PANES_MAX } from '../shared/session-run';
import { wire, WireError } from '../shared/i18n/wire';
import { splitReply } from '../logic/reply-blocks';
import { RECOVERY_REBOOT_MS } from './recovery-postpone';
import { DEFERRED_DETAIL_KEY, type DeferredDetail, lazyReply, withReply, deferredOf, markDeferred } from './turn-detail';
import type { DelegationMemory, DelegationSettled } from './store-delegations';
import type { CompactionMemory } from './store-compactions';
import type { DelegationTextRecord } from './store-types';
import { storeNative, sqliteError, type SessionDb } from './store-native';

interface Status { code: number; value: number; message: string }
interface Rows extends Status { cells: string[] }
/** Startup slots contain one byte buffer and six numbers per row (end offsets for ID, body, fingerprint and candidate, turn position and flag). Value 1 means all requests finished. */
interface Boot extends Status { data: Buffer; ends: number[] }
interface Native {
  slHeads(db: SessionDb): Rows;
  slHead(db: SessionDb, a: string): Rows;
  slStartup(db: SessionDb, a: string, retained: number): Boot;
  slDelegations(db: SessionDb, a: string, refs: string, review: boolean): Rows;
  slCompactions(db: SessionDb, a: string): Rows;
  slReplies(db: SessionDb, a: string, b: string): Rows;
  slDetails(db: SessionDb, a: string, b: string): Rows;
  slDetailsById(db: SessionDb, a: string, b: string): Rows;
  slRange(db: SessionDb, a: string, b: string): Rows;
  slDelivery(db: SessionDb, a: string, b: string): Rows;
  slDelegationText(db: SessionDb, a: string, b: string): Rows;
  slDelegationTask(db: SessionDb, a: string, b: string): Rows;
  slDelegationTasks(db: SessionDb, a: string): Rows;
  slSettled(db: SessionDb, a: string): Rows;
  slDeliveryTexts(db: SessionDb, a: string): Rows;
  slFill(db: SessionDb, a: string, b: string): Rows;
  slViewRange(db: SessionDb, a: string, b: string): Rows;
  slLazy(db: SessionDb, a: string, b: string): Rows;
  slBootReviews(db: SessionDb, a: string): Rows;
  slBoot(db: SessionDb, a: string): Rows;
  slReadRecord(db: SessionDb, kind: string, value: string): Status;
  slOutcomeFiles(db: SessionDb, names: string): Rows;
  slOutcome(db: SessionDb, a: string, b: string): Rows;
  slRecover(db: SessionDb, a: string, b: string): Rows;
  slGap(db: SessionDb): Status;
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
  if (result.code === 1) Object.assign(item, JSON.parse(result.message));
  return result.code === 0 || result.code === 1;
}

/** The turn SQLite holds in full, or undefined when it is absent or can still take an archived result. */
export function finishedTurn(db: SessionDb, sessionId: string, turnId: string): Turn | undefined {
  const [, , record, detail] = arrayStatement(db, 'slDetailsById', sessionId, [turnId]);
  if (record === undefined) return;
  const turn = JSON.parse(record) as Turn;
  if (OUTCOME_OPEN.has(turn.status)) return;
  const { delivery, ...rest } = JSON.parse(detail) as Partial<Turn>;
  return { ...turn, ...rest, ...(turn.delivery && delivery ? { delivery: { ...turn.delivery, ...delivery } } : {}) };
}

/** Request states that slOutcome can replace with an archived result. */
const OUTCOME_OPEN: ReadonlySet<Turn['status']> = new Set(['running', 'waiting-approval', 'stopping', 'unknown']);

/** Concatenate four fields per row (conversation, order, request ID and body). */
type Missing = string[];
export interface IndexState { indexTimer?: NodeJS.Timeout }
export interface DetailState {
  written: Map<string, string[]>;
  viewDetails: Map<DeferredDetail, { reply: string; activity?: Turn['activity']; approvals?: Turn['approvals']; chars: number }>;
  viewChars: number;
}

export interface LoadState extends IndexState {
  outcomeDirectory: string;
  recoveredOutcomes: Array<{ sessionId: string; turnId: string }>;
  written: Map<string, string[]>;
  delegations: Map<string, DelegationMemory>;
  compactions: Map<string, CompactionMemory>;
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
  const prints = new Map<string, string>();
  const order: string[] = [];
  const sources: ReviewSource[] = [];
  for (const line of cells.pop()!.split('\n')) {
    if (!line) continue;
    const note = JSON.parse(line);
    if ('keys' in note) sources.push(note);
    else if ('staleOutputFile' in note) state.staleOutputFiles.push(note.staleOutputFile);
    else state.droppedWriteIds.push(note.droppedWriteId);
  }
  for (let i = 0; i < cells.length; i += 3) {
    order.push(cells[i]);
    prints.set(cells[i], cells[i + 1]);
  }
  return { records: JSON.parse(message), sources, prints, order, maxSeq: Number(cells[2]) };
}

interface BootRow { position: number; id: string | null; marks: number }
const LAZY = 1, MARKED = 2, ACTIVE = 4, NO_ID = 8;
interface BootHead { id: string; valid: number; delegated: number; compacted: number; review: number; keys: string[][] }
const NO_ROWS: ReturnType<typeof grouped> = { records: {}, sources: [], prints: new Map(), order: [], maxSeq: 0 };
type Save = 'all' | 'turn' | 'head' | 'none';
function persist(state: LoadState, session: Session, save: Save, id: string) {
  const actions = {
    all: () => state.save(session), turn: () => state.saveTurn(session, id, true),
    head: () => state.saveHead(session, false), none: () => {},
  };
  actions[save]();
}

export function load(db: SessionDb, resumeAfterCrash = false, state: LoadState): Map<string, Session> {
  const native = storeNative<Native>();
  const folders = state.readFolders();
  const sessions = new Map<string, Session>();
  const partial = new Set<string>();
  const repaired = new Set<string>();
  // Recovery has nothing to change in conversations without unfinished requests, queued requests or compaction records.
  const calm = new Set<string>();
  if (checked(native.slGap(db)).value) throw new WireError(wire('wireRecords.store.sessionFormat'), FORMAT_STOP);
  const repair = !checked(native.slReviewed(db)).value;
  stopTurnIndex(db, state);
  const version = turnDataVersion(db);
  const missing: Missing = [];
  let retained = 0;
  // Keep only IDs in the full list. Release raw text and comparison arrays after reading each conversation.
  checked(native.slSnapshot(db, true));
  try {
    for (const id of checked(native.slHeads(db)).cells) {
      const [header, record] = checked(native.slHead(db, id)).cells;
      const head: BootHead = JSON.parse(header);
      if (!head.valid) throw new WireError(wire('wireRecords.store.sessionFormat'), FORMAT_STOP);
      const { head: value } = JSON.parse(record) as { head: Record<string, unknown> };
      const rows = checked(native.slStartup(db, id, retained));
      const meta: BootRow[] = [], turns: Turn[] = [], prints: string[] = [];
      const lazy = new Set<number>();
      const { data, ends } = rows;
      let from = 0;
      const cell = (end: number) => { const text = data.toString('utf8', from, end); from = end; return text; };
      for (let i = 0; i < ends.length; i += 6) {
        const turnId = cell(ends[i]), body = cell(ends[i + 1]), position = ends[i + 4], marks = ends[i + 5];
        const item: BootRow = { position, id: marks & NO_ID ? null : turnId, marks };
        meta.push(item);
        turns.push(JSON.parse(body));
        prints.push(cell(ends[i + 2]));
        // "=" means the candidate has the same raw text as the body field.
        const candidate = cell(ends[i + 3]);
        if (candidate) {
          const text = candidate === '=' ? body : candidate;
          missing.push(id, String(position), turnId, text);
          retained += text.length;
        }
        if (marks & LAZY) lazy.add(position);
      }
      const { rolePolicy, rolePolicyState, rolePolicyRaw, ...fields } = value;
      const session = { ...fields, ...state.readScopedRolePolicyFields({ id, rolePolicy }), turns } as Session;
      const refs = () => [...(session.queue?.flatMap(entry => entry.delivery ?? []) ?? []),
        ...turns.flatMap(turn => turn.steers?.flatMap(steer => steer.delivery ?? []) ?? [])];
      const delegated = head.delegated ? grouped(native.slDelegations(db, id, JSON.stringify(refs()), !!head.review), state) : NO_ROWS;
      const compacted = head.compacted ? grouped(native.slCompactions(db, id), state) : NO_ROWS;
      Object.assign(session, delegated.records, compacted.records);
      if (delegated.order.length) state.delegations.set(id, { prints: delegated.prints, maxSeq: delegated.maxSeq });
      if (compacted.order.length) state.compactions.set(id, { prints: compacted.prints, order: compacted.order, maxSeq: compacted.maxSeq });
      if (head.review) {
        const review = decoded<{ restore: [number, string][]; keep: number[] }>(native.slBootReviews(db, JSON.stringify({
          queue: session.queue?.map((entry, index) => ({
            keys: head.keys[index], text: entry.text, state: entry.state, delivery: entry.delivery,
            created: Date.parse(entry.createdAt), budget: entry.budget?.budgetId, reason: entry.heldReasonI18n?.key,
          })),
          children: session.childResults?.map(child => child.id),
          turns: session.turns.map(({ status, steers }) => ({ status, steers: steers?.map(steer => ({ status: steer.status, delivery: steer.delivery })) })),
          delegations: session.delegations?.map((item, index) => {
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
        })));
        if (review.restore.length) {
          for (const [index, turnId] of review.restore) session.delegations![index].deliveredTurnId = turnId;
          if (review.keep.length) session.queue = review.keep.map(index => session.queue![index]);
          else delete session.queue;
          repaired.add(id);
        }
      }
      if (rows.value && !session.queue && !session.compactions && !repaired.has(id)) calm.add(id);
      if (!calm.has(id) || (session.folderId !== undefined && !folders.has(session.folderId))) {
        const boot = decoded<{ missing: number; compare: number }>(native.slBoot(db, JSON.stringify({
          changes: rows.message, folder: session.folderId, exists: folders.has(session.folderId!),
          turns: session.turns.map((turn, i) => ({ id: turn.id, stored: meta[i].id, active: meta[i].marks & ACTIVE ? 1 : 0 })),
          queue: session.queue?.map(({ state }) => ({ state })),
          compactions: session.compactions?.map(({ status }) => ({ status })),
        })));
        if (boot.missing) throw new WireError(wire('wireRecords.store.sessionFolderMissing'), '대화에 연결된 분류 폴더가 없어. 원본을 보존하고 시작을 멈췄어.');
        if (boot.compare) partial.add(id);
      }
      for (const item of meta) if (item.marks & MARKED) markDeferred(session.turns[item.position], id, item.id!, item.position);
      deferReplies(db, session, lazy);
      sessions.set(id, session);
      state.written.set(id, prints);
    }
  } finally {
    checked(native.slSnapshot(db, false));
  }
  scheduleTurnIndex(db, missing, version, state);
  // Outcome files stay after their result is stored, so there is about one per request. Only a request that is still open can take one.
  const open = new Set<string>();
  for (const session of sessions.values()) {
    const seen = new Set<string>();
    for (const turn of session.turns) {
      if (!seen.has(turn.id) && OUTCOME_OPEN.has(turn.status)) open.add(`${session.id}-${turn.id}.json`);
      seen.add(turn.id);
    }
  }
  for (const cell of checked(native.slOutcomeFiles(db, JSON.stringify(readdirSync(state.outcomeDirectory)))).cells) {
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
    persist(state, session, result.save, outcome.turn.id);
  }
  for (const session of sessions.values()) {
    if (!calm.has(session.id)) {
      const tail = session.turns.at(-1);
      const result = decoded<Recovery>(native.slRecover(db, JSON.stringify({
        partial: partial.has(session.id), repaired: repaired.has(session.id), resume: resumeAfterCrash,
        temporary: !!session.temporary, reserved: !!session.recovery, engineThreads: session.engineThreads,
        uuid: randomUUID(), delayMs: RECOVERY_REBOOT_MS,
        tail: tail && {
          engine: tail.execution?.engine, model: tail.execution?.model, account: tail.execution?.account?.id,
          persistenceError: !!tail.persistenceError, copied: !!tail.copiedFrom, imported: !!tail.imported,
          engineTurnId: !!tail.engineTurnId, engineEndId: !!tail.engineEndId, delivery: !!tail.delivery,
          chain: tail.recovery, activity: tail.activity?.map(({ kind }) => kind),
          // Avoid triggering lazy accessors on completed requests.
          reply: Object.getOwnPropertyDescriptor(tail, 'reply')?.value,
        },
        turns: session.turns.map(({ id, status, dispatch, approvals, steers, completedAt }) => ({
          id, status, dispatch, completedAt, approvals: approvals?.map(({ status }) => ({ status })),
          steers: steers?.map(({ status, delivery }) => ({ status, delivery })),
        })),
        queue: session.queue, compactions: session.compactions?.map(({ status, completedAt }) => ({ status, completedAt })),
        delegations: session.delegations?.map(({ id, status, deliveredTurnId }) => ({ id, status, deliveredTurnId })),
      }), new Date().toISOString()));
      Object.assign(session, result.head);
      for (const item of result.turns) {
        const turn = session.turns[item.at];
        for (const [i, patch] of item.approvals) Object.assign(turn.approvals![i], patch);
        for (const [i, patch] of item.steers) Object.assign(turn.steers![i], patch);
        Object.assign(turn, item.patch);
        if (item.split) turn.reply = splitReply(turn.reply).body;
      }
      for (const item of result.held) (session.queue ??= []).push({ id: randomUUID(), ...item });
      for (const [i, entry] of result.queue) session.queue![i] = entry;
      for (const [i, patch] of result.compactions) Object.assign(session.compactions![i], patch);
      persist(state, session, result.save, result.id);
    }
    // Reserve an empty field now. Adding a verification timestamp later would change object shape and deoptimize V8 state calculations scanning all turns. Omitted from serialization.
    for (const turn of session.turns) if (turn.status === 'unknown') turn.unknownResolvedAt ??= undefined;
  }
  if (repair) checked(native.slReviewComplete(db));
  return sessions;
}

type QueueEntry = NonNullable<Session['queue']>[number];
type Patches = [number, Record<string, unknown>][];
interface Recovery {
  head: Pick<Session, 'recovery'>;
  save: Save; id: string; held: Omit<QueueEntry, 'id'>[]; queue: [number, QueueEntry][]; compactions: Patches;
  turns: { at: number; approvals: Patches; steers: Patches; split: number; patch: Partial<Turn> }[];
}

/** Pending list for one conversation with deferred replies. Positions reflect startup or cloning. */
interface ReplyGroup { db: SessionDb; sessionId: string; last: number; waiting: Map<number, Turn>; replies: Map<number, string> }
const REPLY_GROUP = Symbol('replyGroup');

// Share accessors across turns. Per-turn accessors force all V8 turn objects into slow dictionary mode.
// A marker references the pending list. Shallow copies carrying it read from the same list.
const REPLY_ACCESSOR: PropertyDescriptor & ThisType<Turn> = {
  enumerable: true, configurable: true,
  get() {
    const mark = deferredOf(this)!;
    const { db, sessionId, last, waiting, replies } = replyGroup(mark)!;
    const { position } = mark;
    // Read-only replies still match the source. Exclude them from comparisons during subsequent full saves too.
    const read = replies.get(position);
    if (read !== undefined) return read;
    // Avoid fetching earlier bodies for each conversation when a remote list reads only the last reply.
    const rows = checked(storeNative<Native>().slLazy(db, sessionId, JSON.stringify({ last, size: TURN_WINDOW, position })));
    for (const cell of rows.cells) {
      const [at, id, reply] = JSON.parse(cell) as [number, string, string | null];
      const target = waiting.get(at);
      if (!target || deferredOf(target)?.turnId !== id) continue;
      if (typeof reply !== 'string') throw new WireError(wire('wireRecords.store.sessionFormat'), FORMAT_STOP);
      replies.set(at, reply);
      waiting.delete(at);
    }
    const reply = replies.get(position);
    if (reply === undefined) throw new WireError(wire('wireRecords.store.sessionFormat'), FORMAT_STOP);
    return reply;
  },
  set(reply: string) {
    const mark = deferredOf(this);
    const group = mark && replyGroup(mark);
    if (group?.waiting.get(mark!.position) === this) group.waiting.delete(mark!.position);
    Object.defineProperty(this, 'reply', { value: reply, enumerable: true, configurable: true, writable: true });
  },
};

function replyGroup(mark: DeferredDetail): ReplyGroup | undefined {
  return (mark as DeferredDetail & { [REPLY_GROUP]?: ReplyGroup })[REPLY_GROUP];
}

/** Load marked replies on first access. Replace affected turns with fresh objects in the same key order. */
export function deferReplies(db: SessionDb, session: Session, deferred: Set<number>): void {
  const group: ReplyGroup = { db, sessionId: session.id, last: session.turns.length - 1, waiting: new Map(), replies: new Map() };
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
  let batch: Turn[] = [];
  let bodies: string[] = [];
  let chars = 0;
  for (const turn of turns.filter(item => deferredOf(item))) {
    const { turn: body, lazy } = memory(turn);
    const text = JSON.stringify({ body, lazy });
    if (batch.length && chars + text.length > FILL_CHARS) {
      fillBatch(db, state, batch, bodies, session);
      batch = [];
      bodies = [];
      chars = 0;
    }
    batch.push(turn);
    bodies.push(text);
    chars += text.length;
  }
  if (batch.length) fillBatch(db, state, batch, bodies, session);
}

function fillBatch(db: SessionDb, state: DetailState, marked: readonly Turn[], bodies: readonly string[], session?: Session): void {
  const wanted = marked.map(turn => {
    const mark = deferredOf(turn)!;
    return { mark, session: session?.id, at: session?.turns[mark.position] === turn ? mark.position : session?.turns.indexOf(turn) };
  });
  const { cells, value, message } = checked(storeNative<Native>().slFill(db, JSON.stringify(wanted), `[${bodies.join(',')}]`));
  const written = session && state.written.get(session.id);
  for (let i = 0; i < cells.length; i += 4) {
    const turn = marked[Number(cells[i])];
    const write = Number(cells[i + 1]);
    const copy = JSON.parse(cells[i + 2]) as Turn;
    if (lazyReply(turn)) turn.reply = copy.reply;
    for (const key of Object.keys(turn)) Reflect.deleteProperty(turn, key);
    Object.assign(turn, copy);
    if (written && write >= 0) written[write] = cells[i + 3];
  }
  if (value === 3) JSON.parse(message); // Propagate the original SyntaxError for corrupt text.
  if (value !== 0) throw new WireError(wire('wireRecords.store.sessionFormat'), FORMAT_STOP);
}

export function rangeCopies(db: SessionDb, state: DetailState, turns: readonly Turn[], first: DeferredDetail): Turn[] | undefined {
  return rangeRows(db, turns, first)?.copies;
}

// Send only JSON.stringify-visible key names and four merge values for in-memory turns. Fill other values here using placeholders in the merged result.
// Per-turn slots contain [merged result, view cache size (-1 uses slCache), placeholder keys].
function rangeRows(db: SessionDb, turns: readonly Turn[], first: DeferredDetail & { session?: string }): { copies: Turn[]; chars: number[] } | undefined {
  const marks = turns.map(turn => {
    const mark = deferredOf(turn);
    if (!mark) return { id: turn.id };
    const { turn: full, lazy } = memory(turn);
    const { reply, activity, approvals, delivery } = full;
    const keys = Object.keys(full).filter(key => full[key as keyof Turn] !== undefined);
    return { id: turn.id, mark, keys, body: { reply, activity, approvals, delivery }, lazy, had: !!turn.delivery };
  });
  const { cells } = checked(storeNative<Native>().slViewRange(db, JSON.stringify(marks), JSON.stringify(first)));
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
  const range = first ? rangeRows(db, missing, { ...first, session: session.id }) : undefined;
  const filled = range?.copies ?? singleCopies(db, state, missing);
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

export function deliveryTexts(db: SessionDb, turns: readonly Turn[]): Map<string, string> {
  const args = turns.map(turn => ({ id: turn.id, delivery: turn.delivery && {}, text: turn.delivery?.text, mark: deferredOf(turn) }));
  return new Map(decoded<[string, string][]>(storeNative<Native>().slDeliveryTexts(db, JSON.stringify(args))));
}

/** For one-time reads such as exports, return a conversation copy populated only for marked turns without mutating memory. Return the original if unmarked. */
export function withDetails(db: SessionDb, state: DetailState, session: Session): Session {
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

export function settledDelegations(db: SessionDb, since: string): DelegationSettled[] {
  return checked(storeNative<Native>().slSettled(db, since)).cells.map(cell => JSON.parse(cell) as DelegationSettled);
}
