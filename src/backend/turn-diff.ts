import { replaceDelegations } from './delegation-state';
import type { SessionView, SessionState, SessionSummary, Snapshot, Turn } from '../shared/contracts';
import {
  OLDER_ID_SEPARATOR, RECORD_DIFF_KNOWN_MAX, SNAPSHOT_DIFF_FIELDS, SNAPSHOT_KNOWN_SESSIONS_MAX, SNAPSHOT_KNOWN_TEXT_MAX, TURN_DIFF_KNOWN_MAX, TURN_DIFF_TEXT_MAX,
  type RecordDiffKnown, type SnapshotDiffField, type SnapshotKnown, type TurnDiffKnown,
} from '../shared/turn-diff';
import { recordSignaturesNative } from './checkpoint-native';
import type { SigFn, ViewSigScope } from './view-sig-cache';

// Pack only filtered and diffed responses. Send the original array for IDs containing the separator.
export function packOlderIds(value: SessionState, known: unknown) {
  const older = value.olderTurns;
  if (!older || !known || typeof known !== 'object' || !('packOlderIds' in known) || known.packOlderIds !== true) return value;
  if (!older.ids.length || older.ids.some(id => id.includes(OLDER_ID_SEPARATOR))) return value;
  return { ...value, olderTurns: { ...older, ids: [] }, packedOlderIds: older.ids.join(OLDER_ID_SEPARATOR) };
}

/** Characters of JSON text per native fingerprint call. Bounds the joined copy for long lists. */
const SIGNATURE_BATCH = 65_536;

/** Fingerprints of the JSON text of each item, in order. */
function signatures(items: readonly unknown[]): string[] {
  const out: string[] = [];
  let lines: string[] = [];
  let size = 0;
  for (const item of items) {
    const text = JSON.stringify(item) ?? '';
    lines.push(text);
    size += text.length;
    if (size < SIGNATURE_BATCH) continue;
    for (const sig of recordSignaturesNative(lines.join('\n'))) out.push(sig);
    lines = [];
    size = 0;
  }
  if (lines.length) for (const sig of recordSignaturesNative(lines.join('\n'))) out.push(sig);
  return out;
}

const turnSignature = (turn: unknown): string => recordSignaturesNative(JSON.stringify(turn) ?? '')[0];

/** Keep known only for plain objects within entry and character limits. Otherwise return an empty map. */
function checkedKnown(known: unknown): TurnDiffKnown {
  if (!known || typeof known !== 'object' || Array.isArray(known)) return {};
  const proto = Object.getPrototypeOf(known);
  if (proto !== Object.prototype && proto !== null) return {};
  const entries = Object.entries(known as Record<string, unknown>);
  if (entries.length > TURN_DIFF_KNOWN_MAX) return {};
  const table: TurnDiffKnown = {};
  for (const [key, value] of entries) {
    if (typeof value !== 'string' || key.length > TURN_DIFF_TEXT_MAX || value.length > TURN_DIFF_TEXT_MAX) return {};
    table[key] = value;
  }
  return table;
}

/**
 * Return a new chat state omitting requests already held by the UI (matching known fingerprints) and adding turnOrder and turnSigs.
 * Leave the input state unchanged.
 */
export function diffSessionState(state: SessionState, known: unknown, sig?: SigFn): SessionState {
  return diffCheckedTurns(state, checkedKnown(known), sig);
}

function diffCheckedTurns(state: SessionState, table: TurnDiffKnown, sig?: SigFn): SessionState {
  if (!state.session) return state;
  const turns = state.session.turns;
  const turnOrder: string[] = [];
  const turnSigs: Record<string, string> = {};
  const sent: typeof turns = [];
  const sigs = sig ? turns.map((turn, index) => sig('turn', turn.id, turn, turnSignature, index === turns.length - 1)) : signatures(turns);
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index];
    turnOrder.push(turn.id);
    const turnSig = sigs[index];
    if (Object.prototype.hasOwnProperty.call(table, turn.id) && table[turn.id] === turnSig) continue;
    turnSigs[turn.id] = turnSig;
    sent.push(turn);
  }
  return { ...state, session: { ...state.session, turns: sent }, turnOrder, turnSigs };
}

/** Validate delegation and compaction history known fields individually. Require plain objects within entry and character limits. Treat invalid fields as absent and send in full. */
function checkedRecords(records: unknown): RecordDiffKnown {
  const checked: RecordDiffKnown = {};
  if (!isPlainObject(records)) return checked;
  for (const name of ['delegations', 'compactions'] as const) {
    const table = records[name];
    if (!isPlainObject(table)) continue;
    const entries = Object.entries(table);
    if (entries.length > RECORD_DIFF_KNOWN_MAX) continue;
    if (!entries.every(([key, value]) => typeof value === 'string' && key.length <= TURN_DIFF_TEXT_MAX && value.length <= TURN_DIFF_TEXT_MAX)) continue;
    checked[name] = Object.fromEntries(entries) as Record<string, string>;
  }
  return checked;
}

/** Diff one array by element. Return null to send the full array if any element lacks a string id. */
function diffRecordArray<T>(items: T[], table: Record<string, string>, kind: 'delegation' | 'compaction', sig?: SigFn): { sent: T[]; order: string[]; sigs: Record<string, string> } | null {
  const order: string[] = [];
  const sigs: Record<string, string> = {};
  const sent: T[] = [];
  for (const item of items) {
    const id = (item as { id?: unknown } | null)?.id;
    if (typeof id !== 'string') return null;
    order.push(id);
  }
  const all = sig ? items.map((item, index) => sig(kind, order[index], item, turnSignature)) : signatures(items);
  for (const [index, item] of items.entries()) {
    const id = order[index];
    const itemSig = all[index];
    if (Object.prototype.hasOwnProperty.call(table, id) && table[id] === itemSig) continue;
    sigs[id] = itemSig;
    sent.push(item);
  }
  return { sent, order, sigs };
}

/**
 * Build recordDiff by omitting delegation and compaction history entries matching UI fingerprints. Preserve the input.
 * Leave arrays unchanged if the known field or array is absent or any element lacks a string ID.
 */
export function diffSessionRecords(session: SessionView, records: unknown, sig?: SigFn): { session: SessionView; recordDiff: NonNullable<SessionState['recordDiff']> } {
  const checked = checkedRecords(records);
  const recordDiff: NonNullable<SessionState['recordDiff']> = {};
  const out: SessionView = { ...session };
  if (checked.delegations && Array.isArray(session.delegations)) {
    const diffed = diffRecordArray(session.delegations, checked.delegations, 'delegation', sig);
    if (diffed) { replaceDelegations(out, diffed.sent); recordDiff.delegationOrder = diffed.order; recordDiff.delegationSigs = diffed.sigs; }
  }
  if (checked.compactions && Array.isArray(session.compactions)) {
    const diffed = diffRecordArray(session.compactions, checked.compactions, 'compaction', sig);
    if (diffed) { out.compactions = diffed.sent; recordDiff.compactionOrder = diffed.order; recordDiff.compactionSigs = diffed.sigs; }
  }
  return { session: out, recordDiff };
}

type ViewRead = (select?: (turns: Turn[]) => Turn[]) => SessionState;

/** Return unchanged state for undefined known. Otherwise apply request diffs followed by delegation and compaction history diffs if records is present. */
export function applyKnownDiff(view: SessionState | ViewRead, known: unknown, records?: unknown, cache?: ViewSigScope): SessionState {
  // Treat null as absent. Web and connection windows use this JSON placeholder when supplying only the fifth argument recordScope.
  if (known === undefined || known === null) return typeof view === 'function' ? view() : view;
  try {
    const table = checkedKnown(known);
    // Before detail lookup omit requests with valid prior and UI fingerprints. Preserve full order and record scope.
    let order: string[] | undefined;
    const state = typeof view !== 'function' ? view : !cache ? view() : view(turns => {
      const send = turns.filter((turn, index) => !Object.hasOwn(table, turn.id)
        || !cache.knownTurn(turn, index === turns.length - 1, table[turn.id]));
      if (send.length !== turns.length) order = turns.map(turn => turn.id);
      return send;
    });
    const diffed = diffCheckedTurns(state, table, cache?.sig);
    if (order && diffed.session) diffed.turnOrder = order;
    if (records === undefined || !diffed.session) return diffed;
    const parts = diffSessionRecords(diffed.session, records, cache?.sig);
    return { ...diffed, session: parts.session, recordDiff: parts.recordDiff };
  } finally { cache?.finish(); }
}

/** Is this a plain object with Object.prototype or null as its prototype? */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Is this a plausible fingerprint string within the length limit? */
function isSignatureText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= SNAPSHOT_KNOWN_TEXT_MAX;
}

/** Validate known for full state requests. Any shape or limit violation means empty known, sending everything in diff form. */
function checkedSnapshotKnown(known: unknown): SnapshotKnown {
  if (!isPlainObject(known)) return {};
  const checked: SnapshotKnown = {};
  if (known.turns !== undefined) checked.turns = checkedKnown(known.turns);
  if (known.records !== undefined) checked.records = checkedRecords(known.records);
  if (known.sessions !== undefined) {
    const sessions = known.sessions;
    if (!Array.isArray(sessions) || sessions.length > SNAPSHOT_KNOWN_SESSIONS_MAX || !sessions.every(isSignatureText)) return {};
    checked.sessions = sessions;
  }
  if (known.sessionOrder !== undefined) {
    if (!isSignatureText(known.sessionOrder)) return {};
    checked.sessionOrder = known.sessionOrder;
  }
  if (known.fields !== undefined) {
    if (!isPlainObject(known.fields)) return {};
    const fields: SnapshotKnown['fields'] = {};
    for (const name of SNAPSHOT_DIFF_FIELDS) {
      const sig = known.fields[name];
      if (sig === undefined) continue;
      if (!isSignatureText(sig)) return {};
      fields[name] = sig;
    }
    checked.fields = fields;
  }
  return checked;
}

// Reuse prior fingerprints only for immutably assembled list rows.
const summarySigs = new WeakMap<SessionSummary, string>();

/** Separate type for diffed full state because omitted Snapshot fields (engines, engine, worktrees) may be absent. */
export type DiffedSnapshot = Omit<Snapshot, SnapshotDiffField> & Partial<Pick<Snapshot, SnapshotDiffField>>;

/**
 * Return new full state omitting items matching known UI fingerprints and adding the snapshotDiff marker.
 * Limit changes to chat list entries, requests in the viewed chat and the engines, engine and worktrees fields.
 * Preserve all other fields and leave the input unchanged.
 */
export function diffSnapshot(snapshot: Snapshot, known: unknown): DiffedSnapshot {
  if (!Array.isArray(snapshot.sessions)) return snapshot;
  const checked = checkedSnapshotKnown(known);
  const have = new Set(checked.sessions ?? []);
  const order: string[] = [];
  const sessionSigs: Record<string, string> = {};
  const sent: SessionSummary[] = [];
  for (const item of snapshot.sessions) order.push(item.id);
  // Fingerprint the order, the large fields and the rows without a kept fingerprint together.
  // Web connection diagnostics count only enabled engines in the response. Include engines even if only the enabled map changed.
  const names = SNAPSHOT_DIFF_FIELDS.filter(name => snapshot[name] !== undefined);
  const rows = snapshot.sessions.filter(item => !summarySigs.has(item));
  const [sessionOrderSig, ...rest] = signatures([order, ...names.map(name => name === 'engines' ? [snapshot.engines, snapshot.engineEnabled] : snapshot[name]), ...rows]);
  const fresh = new Map(rows.map((item, index) => [item, rest[names.length + index]]));
  for (const [item, sig] of fresh) if (Object.isFrozen(item)) summarySigs.set(item, sig);
  for (const item of snapshot.sessions) {
    const sig = fresh.get(item) ?? summarySigs.get(item)!;
    if (have.has(sig)) continue;
    sessionSigs[item.id] = sig;
    sent.push(item);
  }
  const omitted: SnapshotDiffField[] = [];
  const fieldSigs: Partial<Record<SnapshotDiffField, string>> = {};
  const out: Record<string, unknown> = { ...snapshot, sessions: sent };
  for (const [index, name] of names.entries()) {
    const sig = rest[index];
    fieldSigs[name] = sig;
    if (checked.fields?.[name] !== sig) continue;
    omitted.push(name);
    delete out[name];
  }
  if (snapshot.session && checked.turns !== undefined) {
    const turns = diffSessionState({ session: snapshot.session }, checked.turns);
    out.session = turns.session;
    out.turnOrder = turns.turnOrder;
    out.turnSigs = turns.turnSigs;
    if (checked.records !== undefined && turns.session) {
      const parts = diffSessionRecords(turns.session, checked.records);
      out.session = parts.session;
      out.recordDiff = parts.recordDiff;
    }
  }
  out.snapshotDiff = { omitted, ...(checked.sessionOrder === sessionOrderSig ? {} : { sessionOrder: order }), sessionOrderSig, sessionSigs, fieldSigs };
  return out as DiffedSnapshot;
}
