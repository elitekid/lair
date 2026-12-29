import { pendingSaveRows } from './store-native-save';
import { randomUUID } from 'node:crypto';
import { storeNative, type MemoryFacts, type MemoryNative, type RuleViewAccounts, type RuleViewConfig, type SessionDb } from './store-native';
import { autoCall, findSame } from './store-native-auto';
import type { CommonMemory, CommonMemoryHow, CommonMemoryLogEntry, CommonMemoryScope, CommonMemorySource, EngineId, MemoryCandidate, TurnMemoryDelivery } from '../shared/contracts';
import { COMMON_MEMORY_LIMITS, SHORT_MEMORY_LIMIT, memoryChars } from '../shared/common-memory';
import { singleLineMemory } from '../logic/memory-line';
import type { WireText } from '../shared/i18n/wire';
import { readMemoryOrigins, type MemoryOriginRow } from './store-migrate';
import { parseExpiry } from './expiry';

export const ID_TEXT = /^[A-Za-z0-9_-]{1,80}$/;
export const VERSION = /^[a-f\d]{12}$/;
export const SCOPES: readonly string[] = ['global', 'project', 'session'];

/** New memory input. The owner is projectId for project scope or sessionId for conversation scope, separate from source. */
export interface MemoryInput { scope: CommonMemoryScope; projectId?: string; sessionId?: string; text: string; how: CommonMemoryHow; source?: CommonMemorySource; /** Expiration in UTC ISO format. The caller filters past times. */ expiresAt?: string;
  /** Engines that receive it. Omitted means every engine. */ engines?: EngineId[]; enabled?: boolean; title?: string }
/** Fields an edit may replace. An omitted field keeps its value and null engines means every engine. */
export interface MemoryEdit { text: string; expiresAt?: string | null; engines?: EngineId[] | null; enabled?: boolean; title?: string }
/** A rule row, a memory that also goes to delegated workers with the files of its place. */
export interface RuleRow { id: string; place: 'user' | 'workspace'; scope: 'global' | 'project'; projectId?: string; text: string; engines: EngineId[]; enabled: boolean; title?: string; how: CommonMemoryHow; sourceSessionId?: string; expiresAt?: string | null; at: string }

export type MemoryWrite =
  | { ok: true; memory: CommonMemory }
  | { ok: false; code: 'limit'; error: string; errorI18n: WireText; usage: number }
  | { ok: false; code: 'stale' | 'not-found' | 'invalid'; error: string; errorI18n: WireText; current?: CommonMemory };

type MemoryRemove = { ok: true; removedId: string } | { ok: false; code: 'stale' | 'not-found'; error: string; errorI18n: WireText; current?: CommonMemory };

type Delivery = Pick<CommonMemory, 'id' | 'rev' | 'scope' | 'text'> & { expiresAt: string | null };
const live = (ms?: number) => ms === undefined ? undefined : new Date(ms).toISOString();

type MemoryRevisionRow = { id: string; rev: number; scope?: CommonMemoryScope; sessionId?: string; text?: string; expiresAt?: string; engines?: EngineId[]; enabled?: false; title?: string; deleted?: true; latest?: true };

export class CommonMemoryTables {
  // Read the default clock from SQLite after acquiring the write lock.
  constructor(private readonly db: SessionDb, private readonly now?: () => string) {}

  /** One shared memory request, validated and stored natively on this connection and clock. */
  request(config: RuleViewConfig, active: RuleViewAccounts, facts: Omit<MemoryFacts, 'at'>, action: string) {
    return storeNative<MemoryNative>().cmRequest(this.db, config, active, { ...facts, at: this.now?.() ?? '' }, action);
  }

  list(liveAt?: number): CommonMemory[] {
    return autoCall(this.db, 'saList', { live: live(liveAt) });
  }
  /** Only the rows that hold shared rules. */
  rules(liveAt?: number): CommonMemory[] {
    return autoCall(this.db, 'saList', { live: live(liveAt), placed: true });
  }
  listSession(sessionId: string, liveAt?: number): CommonMemory[] {
    return autoCall(this.db, 'saListSession', { sessionId, live: live(liveAt) });
  }
  forDelivery(sessionId: string, projectId: string | undefined, liveAt: number, engine?: EngineId) {
    return autoCall<{ global: Delivery[]; project: Delivery[]; own: Delivery[] }>(this.db, 'saForDelivery', { sessionId, projectId, live: live(liveAt), engine });
  }

  nextExpiry(): string | undefined {
    return autoCall<[string[], string | null]>(this.db, 'saNextExpiry', { ends: [], at: this.now?.() })[1] ?? undefined;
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
  private writeValues(expiresAt?: string | null, item: number = COMMON_MEMORY_LIMITS.item) {
    return { at: this.now?.(), limits: { item, scope: COMMON_MEMORY_LIMITS.scope }, expiresAt, iso: parseExpiry(expiresAt ?? '') };
  }
  add(input: MemoryInput, itemLimit?: number): MemoryWrite {
    return autoCall(this.db, 'saAdd', { ...input, id: randomUUID(), ...this.writeValues(input.expiresAt, itemLimit) });
  }
  /** Write memory and the import ledger completion record in one transaction. */
  addThen(input: MemoryInput, item: { runId: string; seq: number }): MemoryWrite {
    return autoCall(this.db, 'saAddThen', { ...input, ...item, id: randomUUID(), ...this.writeValues(input.expiresAt) });
  }
  edit(id: string, rev: number, change: MemoryEdit, itemLimit?: number): MemoryWrite {
    return autoCall(this.db, 'saEdit', { ...change, id, rev, ...this.writeValues(change.expiresAt, itemLimit) });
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
  revision(id: string, rev: number): MemoryRevisionRow {
    return autoCall(this.db, 'saRevision', { id, rev });
  }
  /** revision for a whole list in one query, in the order asked. One query per row is cheaper below two rows. */
  revisions(items: ReadonlyArray<{ id: string; rev: number }>): MemoryRevisionRow[] {
    if (items.length < 2) return items.map(({ id, rev }) => this.revision(id, rev));
    return autoCall(this.db, 'saRevisions', { items: items.map(({ id, rev }) => ({ id, rev })) });
  }
  /** Save shared rules in one transaction. adopt also clears the rules an older version kept in settings. */
  saveRules(change: { at: string; remove: string[]; edits: Array<Omit<RuleRow, 'place' | 'at' | 'expiresAt'>>; adds: RuleRow[]; order: string[]; adopt?: true }): void {
    autoCall(this.db, 'saSaveRules', change);
  }
  revisionText(id: string, rev: number): { scope: CommonMemoryScope; projectId?: string; sessionId?: string; text: string; expiresAt?: string; engines?: EngineId[]; enabled?: false; title?: string } | undefined {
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
    const text = singleLineMemory(entry.text);
    if (!text || memoryChars(text) > SHORT_MEMORY_LIMIT) continue;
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
