import { pendingSaveRows } from './store-native-save';
import { randomUUID } from 'node:crypto';
import { storeNative, type MemoryFacts, type MemoryNative, type RuleViewAccounts, type RuleViewConfig, type SessionDb } from './store-native';
import { autoCall, findSame } from './store-native-auto';
import type { CommonMemory, CommonMemoryHow, CommonMemoryScope, CommonMemorySource, EngineId } from '../shared/contracts';
import { COMMON_MEMORY_LIMITS } from '../shared/common-memory';
import type { WireText } from '../shared/i18n/wire';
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


export class CommonMemoryTables {
  // Read the default clock from SQLite after acquiring the write lock.
  constructor(private readonly db: SessionDb, private readonly now?: () => string) {}

  /** One shared memory request, validated and stored natively on this connection and clock. */
  request(config: RuleViewConfig, active: RuleViewAccounts, facts: Omit<MemoryFacts, 'at'>, action: string) {
    const native = storeNative<MemoryNative>();
    // The connection keeps the rule view; its homes and table do not change while the app runs.
    if (!this.ruled) this.ruled = native.cmRules(this.db, config);
    return native.cmRequest(this.db, active, { ...facts, at: this.now?.() ?? '' }, action);
  }
  private ruled = false;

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
  remove(id: string, rev: number): MemoryRemove {
    return autoCall(this.db, 'saRemove', { id, rev, at: this.now?.() });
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
