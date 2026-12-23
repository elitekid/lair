import type { Compaction, Delegation, SessionSummary, Snapshot, Turn } from '../shared/contracts.js';
import { SNAPSHOT_DIFF_FIELDS, SNAPSHOT_KNOWN_SESSIONS_MAX, type RecordDiffKnown, type SnapshotKnown } from '../shared/turn-diff.js';

/**
 * Renderer fingerprint storage and reconstruction for full-state delta transfers.
 * Return values without touching global UI state. Callers apply via acceptMarked.
 */

/** Map conversation list objects to backend fingerprints. Only fingerprinted entries qualify for known. */
const sessionSignatures = new WeakMap<SessionSummary, string>();
/** Map engines, engine and worktrees value objects to backend fingerprints. */
const fieldSignatures = new WeakMap<object, string>();
/** Map restored snapshots to conversation ID order fingerprints. */
const orderSignatures = new WeakMap<Snapshot, string>();

/**
 * Discard fingerprints after in-place UI edits to list items. Otherwise the server omits matching items,
 * preventing restoration of server values. The next fetch includes the edited item again.
 */
export function forgetSessionSignature(item: SessionSummary): void {
  sessionSignatures.delete(item);
}

/**
 * Build known from the request-time baseline including only server-issued fingerprints.
 * Return even an empty known since sending it enables backend delta responses with fingerprints.
 * turns maps pane conversation turns to fingerprints. Omission disables turn deltas.
 */
export function snapshotKnownOf(base: Snapshot | null, turns: Record<string, string> | undefined, records?: RecordDiffKnown): SnapshotKnown {
  const known: SnapshotKnown = { packOlderIds: true };
  if (turns) known.turns = turns;
  if (records) known.records = records;
  if (!base) return known;
  const sessions: string[] = [];
  for (const item of base.sessions) {
    const sig = sessionSignatures.get(item);
    if (sig !== undefined && sessions.length < SNAPSHOT_KNOWN_SESSIONS_MAX) sessions.push(sig);
  }
  if (sessions.length) known.sessions = sessions;
  const order = orderSignatures.get(base);
  if (order !== undefined) known.sessionOrder = order;
  const fields: NonNullable<SnapshotKnown['fields']> = {};
  for (const name of SNAPSHOT_DIFF_FIELDS) {
    const sig = fieldSignatures.get(base[name]);
    if (sig !== undefined) fields[name] = sig;
  }
  if (Object.keys(fields).length) known.fields = fields;
  return known;
}

/**
 * Fill snapshotDiff responses from the baseline to restore full state. Pass unmarked older host responses through unchanged.
 * turns contains merged turn deltas, undefined without turnOrder or null on mismatch.
 * records contains merged delegation and compaction arrays. Without recordDiff it is undefined and response arrays pass through. Null indicates mismatch.
 * Return null for mismatches such as missing baseline items or fields. Caller retries once without known.
 */
export function restoreSnapshot(value: Snapshot, base: Snapshot | null, turns: Turn[] | null | undefined,
  records?: { delegations?: Delegation[]; compactions?: Compaction[] } | null): Snapshot | null {
  const diff = value.snapshotDiff;
  if (!diff) return value;
  if (turns === null || records === null || !Array.isArray(value.sessions) || !Array.isArray(diff.omitted)) return null;
  const { snapshotDiff: _diff, turnOrder: _order, turnSigs: _sigs, recordDiff: _records, ...rest } = value;
  const restored: Snapshot = { ...rest };
  for (const name of diff.omitted) {
    // Fill only recognized fields with available baseline values.
    if (!SNAPSHOT_DIFF_FIELDS.includes(name) || !base?.[name]) return null;
    (restored as unknown as Record<string, unknown>)[name] = base[name];
  }
  for (const name of SNAPSHOT_DIFF_FIELDS) {
    const sig = diff.fieldSigs?.[name];
    if (typeof sig === 'string' && !diff.omitted.includes(name) && restored[name]) fieldSignatures.set(restored[name], sig);
  }
  const received = new Map<string, SessionSummary>();
  for (const item of value.sessions) {
    if (!item || typeof item.id !== 'string' || received.has(item.id)) return null;
    received.set(item.id, item);
  }
  const kept = new Map<string, SessionSummary>();
  for (const item of base?.sessions ?? []) kept.set(item.id, item);
  const order = diff.sessionOrder ?? (base ? base.sessions.map(item => item.id) : null);
  if (!Array.isArray(order) || new Set(order).size !== order.length) return null;
  if (diff.sessionOrder === undefined && (!base || orderSignatures.get(base) !== diff.sessionOrderSig)) return null;
  const sessions: SessionSummary[] = [];
  for (const id of order) {
    const fresh = received.get(id);
    if (fresh) {
      const sig = diff.sessionSigs?.[id];
      // Reuse elements and preserve keyboard focus for matching fingerprints even on rows resent beyond the known limit.
      const old = kept.get(id);
      const same = old && typeof sig === 'string' && sessionSignatures.get(old) === sig;
      if (!same && typeof sig === 'string') sessionSignatures.set(fresh, sig);
      received.delete(id);
      sessions.push(same ? old : fresh);
      continue;
    }
    const old = kept.get(id);
    if (!old || !sessionSignatures.has(old)) return null;
    sessions.push(old);
  }
  if (received.size) return null;
  restored.sessions = base && sessions.length === base.sessions.length && sessions.every((item, i) => item === base.sessions[i])
    ? base.sessions : sessions;
  if (turns && value.session) restored.session = { ...value.session, turns };
  if (records && restored.session) restored.session = { ...restored.session, ...records };
  if (typeof diff.sessionOrderSig === 'string') orderSignatures.set(restored, diff.sessionOrderSig);
  return restored;
}
