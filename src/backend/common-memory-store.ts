import { pendingSaveRows } from './store-native-save';
import { randomUUID } from 'node:crypto';
import { storeNative, type SessionDb, type StoreResult } from './store-native';
import { decode } from './store-native-settings-calls';
import { autoCall, findSame } from './store-native-auto';
import type { CommonMemory, CommonMemoryHow, CommonMemoryLogEntry, CommonMemoryScope, CommonMemorySource, MemoryCandidate, TurnMemoryDelivery } from '../shared/contracts';
import { COMMON_MEMORY_LIMITS, memoryChars, normalizeMemoryText } from '../shared/common-memory';
import type { WireText } from '../shared/i18n/wire';
import { readMemoryOrigins, type MemoryOriginRow } from './store-migrate';
import { parseExpiry } from './expiry';

export const ID_TEXT = /^[A-Za-z0-9_-]{1,80}$/;
export const VERSION = /^[a-f\d]{12}$/;
export const SCOPES: readonly string[] = ['global', 'project', 'session'];

/** For 'rules' decisions, text is the sentence inserted into the rules file. For memory decisions, the stored memory is authoritative. */
export interface MemoryDecision { turnId: string; key: string; state: 'saved' | 'dismissed'; memoryId?: string; rev?: number; how: 'candidate' | 'auto' | 'rules'; at: string; text?: string }

/** New memory input. The owner is projectId for project scope or sessionId for conversation scope, separate from source. */
export interface MemoryInput { scope: CommonMemoryScope; projectId?: string; sessionId?: string; text: string; how: CommonMemoryHow; source?: CommonMemorySource; /** Expiration in UTC ISO format. The caller filters past times. */ expiresAt?: string }

export type MemoryWrite =
  | { ok: true; memory: CommonMemory }
  | { ok: false; code: 'limit'; error: string; errorI18n: WireText; usage: number }
  | { ok: false; code: 'stale' | 'not-found' | 'invalid'; error: string; errorI18n: WireText; current?: CommonMemory };

export type CandidateSave =
  | { ok: true; memory: CommonMemory; decision: MemoryDecision }
  | { ok: false; code: 'decided'; decision: MemoryDecision }
  | { ok: false; code: 'expired' }
  | { ok: false; code: 'limit'; error: string; errorI18n: WireText; usage: number };

type MemoryRemove = { ok: true; removedId: string } | { ok: false; code: 'stale' | 'not-found'; error: string; errorI18n: WireText; current?: CommonMemory };

export type CandidateUndo =
  | { ok: true; removedId: string; decision: MemoryDecision }
  | { ok: false; code: 'no-decision' | 'not-undoable' | 'stale'; current?: CommonMemory };


type CandidateComparison =
  | { same: true; expiresAt?: string }
  | { similar: Pick<CommonMemory, 'id' | 'scope' | 'sessionId' | 'text' | 'expiresAt'> }
  | null;

type Delivery = Pick<CommonMemory, 'id' | 'rev' | 'scope' | 'text'> & { expiresAt: string | null };
const live = (ms?: number) => ms === undefined ? undefined : new Date(ms).toISOString();

export class CommonMemoryTables {
  // Read the default clock from SQLite after acquiring the write lock.
  constructor(private readonly db: SessionDb, private readonly now?: () => string) {}

  list(liveAt?: number): CommonMemory[] {
    return autoCall(this.db, 'saList', { live: live(liveAt) });
  }
  listSession(sessionId: string, liveAt?: number): CommonMemory[] {
    return autoCall(this.db, 'saListSession', { sessionId, live: live(liveAt) });
  }
  forDelivery(sessionId: string, projectId: string | undefined, liveAt: number) {
    return autoCall<{ global: Delivery[]; project: Delivery[]; own: Delivery[] }>(this.db, 'saForDelivery', { sessionId, projectId, live: live(liveAt) });
  }

  private candidateEnds: string[] = [];
  nextExpiry(): string | undefined {
    const [ends, next] = autoCall<[string[], string | null]>(this.db, 'saNextExpiry', { ends: this.candidateEnds, at: this.now?.() });
    this.candidateEnds = ends;
    return next ?? undefined;
  }
  noteCandidateExpiry(iso: string | undefined): boolean {
    const [ends, notify] = autoCall<[string[], boolean]>(this.db, 'saNoteCandidateExpiry', { ends: this.candidateEnds, at: this.now?.(), iso: new Date(iso ?? '') });
    this.candidateEnds = ends;
    return notify;
  }

  get(id: string): CommonMemory | undefined {
    return autoCall(this.db, 'saGet', { id });
  }
  usage(scope: CommonMemoryScope, owner?: string, except?: string): number {
    return autoCall(this.db, 'saUsage', { scope, owner, except, at: this.now?.() });
  }
  origins(ids: ReadonlySet<string>): Map<string, MemoryOriginRow> {
    return readMemoryOrigins(this.db, ids);
  }
  projectIdsWithMemory(): string[] {
    return autoCall(this.db, 'saProjectIdsWithMemory', {});
  }
  findSame(scope: CommonMemoryScope, owner: string | undefined, text: string): CommonMemory | undefined {
    return findSame(this.db, { scope, owner, at: this.now?.() }, text);
  }
  compareCandidates(scope: CommonMemoryScope, owner: string | undefined, texts: (string | undefined)[]): CandidateComparison[] {
    const native = storeNative<{ saCompareCandidates(db: SessionDb, args: string): StoreResult }>();
    // SQLite cannot return a half emoji as text. Similarity ignores it like any other symbol.
    return decode(native.saCompareCandidates(this.db, JSON.stringify({ scope, owner, at: this.now?.(), texts: texts.map(text => text?.replace(/[\ud800-\udfff]/gu, '\ufffd')) })));
  }

  private writeValues(expiresAt?: string | null) {
    return { at: this.now?.(), limits: COMMON_MEMORY_LIMITS, expiresAt, iso: parseExpiry(expiresAt ?? '') };
  }
  add(input: MemoryInput): MemoryWrite {
    return autoCall(this.db, 'saAdd', { ...input, id: randomUUID(), ...this.writeValues(input.expiresAt) });
  }
  /** Write memory and the import ledger completion record in one transaction. */
  addThen(input: MemoryInput, item: { runId: string; seq: number }): MemoryWrite {
    return autoCall(this.db, 'saAddThen', { ...input, ...item, id: randomUUID(), ...this.writeValues(input.expiresAt) });
  }
  edit(id: string, rev: number, text: string, expiresAt?: string | null): MemoryWrite {
    return autoCall(this.db, 'saEdit', { id, rev, text, ...this.writeValues(expiresAt) });
  }
  expire(id: string, rev: number): MemoryWrite {
    return autoCall(this.db, 'saExpire', { id, rev, ...this.writeValues() });
  }
  extend(id: string, rev: number, expiresAt: string | null): MemoryWrite {
    return autoCall(this.db, 'saExtend', { id, rev, ...this.writeValues(expiresAt) });
  }
  move(id: string, rev: number, scope: CommonMemoryScope, owner?: string): MemoryWrite {
    return autoCall(this.db, 'saMove', { id, rev, scope, owner, ...this.writeValues() });
  }
  remove(id: string, rev: number): MemoryRemove {
    return autoCall(this.db, 'saRemove', { id, rev, at: this.now?.() });
  }
  logs(limit: number): CommonMemoryLogEntry[] {
    return autoCall(this.db, 'saLogs', { limit });
  }
  revision(id: string, rev: number): { id: string; rev: number; scope?: CommonMemoryScope; sessionId?: string; text?: string; expiresAt?: string; deleted?: true; latest?: true } {
    return autoCall(this.db, 'saRevision', { id, rev });
  }
  revisionText(id: string, rev: number): { scope: CommonMemoryScope; projectId?: string; sessionId?: string; text: string; expiresAt?: string } | undefined {
    return autoCall(this.db, 'saRevisionText', { id, rev });
  }
  copySessionInside(fromSessionId: string, toSessionId: string): number {
    const args = { fromSessionId, toSessionId, at: this.now?.() };
    const pending = pendingSaveRows(this.db);
    if (!pending) return autoCall(this.db, 'saCopySessionInside', args);
    const rows = autoCall<string[][]>(this.db, 'saBranchRows', args);
    for (const row of rows) pending.memory.push(...row);
    return rows.length;
  }
  purgeSession(sessionId: string): number {
    return autoCall(this.db, 'saPurgeSession', { sessionId, at: this.now?.() });
  }
  purgeOrphanSessions(): number {
    return autoCall(this.db, 'saPurgeOrphanSessions', { at: this.now?.() });
  }
  decision(turnId: string, key: string): MemoryDecision | undefined {
    return autoCall(this.db, 'saDecision', { turnId, key });
  }
  decisionsFor(turnIds: string[]): Map<string, MemoryDecision> {
    return new Map(autoCall<[string, MemoryDecision][]>(this.db, 'saDecisionsFor', { turnIds }));
  }
  /** Turns marked for automatic saving without a completion record, as [conversation, turn]. */
  autoPending(): [string, string][] {
    return autoCall(this.db, 'saAutoPending', {});
  }
  autoDone(turnId: string): boolean {
    return autoCall(this.db, 'saAutoDone', { turnId });
  }
  markAutoDone(turnId: string): void {
    autoCall(this.db, 'saMarkAutoDone', { turnId, at: this.now?.() });
  }
  saveCandidate(turnId: string, key: string, input: MemoryInput & { how: 'candidate' | 'auto'; source: CommonMemorySource }, candidateExpiresAt?: string): CandidateSave {
    return autoCall(this.db, 'saSaveCandidate', { turnId, key, ...input, id: randomUUID(), ...this.writeValues(input.expiresAt), candidateIso: new Date(candidateExpiresAt ?? '') });
  }
  saveRuleCandidate(turnId: string, key: string, text: string): { ok: true } | { ok: false; decision: MemoryDecision } {
    return autoCall(this.db, 'saSaveRuleCandidate', { turnId, key, text, at: this.now?.() });
  }
  dismissCandidate(turnId: string, key: string): { created: boolean; decision: MemoryDecision } {
    return autoCall(this.db, 'saDismissCandidate', { turnId, key, at: this.now?.() });
  }
  undoCandidate(turnId: string, key: string): CandidateUndo {
    return autoCall(this.db, 'saUndoCandidate', { turnId, key, at: this.now?.() });
  }
}

/**
 * Normalize Turn.memory, Turn.memoryCandidates and conversation memoryOff. Drop only malformed fields and retain the turn.
 * Shared by read validation (store.ts) and pre-save normalization (service.ts).
 */
export function normalizeTurnMemory(input: unknown): TurnMemoryDelivery | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  if (value.state !== 'sent' && value.state !== 'withdrawn' && value.state !== 'off') return undefined;
  const reason = value.reason === 'temporary' || value.reason === 'session-off' || value.reason === 'empty' ? value.reason : undefined;
  const version = typeof value.version === 'string' && VERSION.test(value.version) ? value.version : undefined;
  const items = Array.isArray(value.items) ? value.items.flatMap(item => {
    const entry = item as Record<string, unknown> | null;
    return entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && ID_TEXT.test(entry.id) && typeof entry.rev === 'number'
      && Number.isSafeInteger(entry.rev) && entry.rev >= 1 && typeof entry.scope === 'string' && SCOPES.includes(entry.scope)
      ? [{ id: entry.id, rev: entry.rev, scope: entry.scope as CommonMemoryScope }] : [];
  }).slice(0, 4000) : undefined;
  const chars = typeof value.chars === 'number' && Number.isSafeInteger(value.chars) && value.chars >= 0 ? value.chars : undefined;
  return { state: value.state, ...(value.reused === true ? { reused: true } : {}), ...(reason ? { reason } : {}),
    ...(version ? { version } : {}), ...(items ? { items } : {}), ...(chars !== undefined ? { chars } : {}) };
}

export function normalizeMemoryCandidates(input: unknown): MemoryCandidate[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const seen = new Set<string>();
  const list: MemoryCandidate[] = [];
  for (const item of input) {
    const entry = item as Record<string, unknown> | null;
    if (entry === null || typeof entry !== 'object' || typeof entry.key !== 'string' || !/^m[1-9]\d?$/.test(entry.key) || seen.has(entry.key)
      || typeof entry.text !== 'string' || typeof entry.scope !== 'string' || !SCOPES.includes(entry.scope)) continue;
    const text = normalizeMemoryText(entry.text);
    if (!text || memoryChars(text) > COMMON_MEMORY_LIMITS.item) continue;
    // Discard candidates with unreadable expiration values, including nonstrings. Only an absent field means indefinite duration, even for rules.
    const until = typeof entry.expiresAt === 'string' ? parseExpiry(entry.expiresAt) : undefined;
    if (entry.expiresAt !== undefined && !until) continue;
    // As in memory-context parseCandidateLine, downgrade expiring rules to project memory candidates.
    const rule = entry.rule === true && !until;
    seen.add(entry.key);
    // Rules start with project scope. Preserve it on downgrade to prevent global candidates.
    list.push({ key: entry.key, text, scope: entry.rule === true ? 'project' : entry.scope as CommonMemoryScope,
      ...(typeof entry.projectId === 'string' && ID_TEXT.test(entry.projectId) ? { projectId: entry.projectId } : {}),
      ...(typeof entry.sensitive === 'string' && entry.sensitive && entry.sensitive.length <= 80 ? { sensitive: entry.sensitive } : {}), ...(rule ? { rule: true as const } : {}),
      // Rule candidates never expire. Preserve past dates for the card to flag.
      ...(until ? { expiresAt: until } : {}) });
    if (list.length >= 3) break;
  }
  return list.length ? list : undefined;
}

/** Normalize one turn record in place, dropping only malformed fields. */
export function normalizeTurnMemoryFields(turn: Record<string, unknown>): void {
  if (turn.memory !== undefined) { const memory = normalizeTurnMemory(turn.memory); if (memory) turn.memory = memory; else delete turn.memory; }
  if (turn.memoryAuto !== undefined && turn.memoryAuto !== true) delete turn.memoryAuto;
  if (turn.memoryCandidates !== undefined) { const list = normalizeMemoryCandidates(turn.memoryCandidates); if (list) turn.memoryCandidates = list; else delete turn.memoryCandidates; }
}
