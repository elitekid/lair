import type { EngineId } from '../shared/contracts';
import { checkpoints } from './checkpoint-native';

/**
 * SQLite storage connection (native/checkpoints/store_open.pruv SessionDb). The backend uses only this .node module's bridge/sqlite.
 * TypeScript bindings for native/checkpoints/store_*.pruv live in src/backend/store-native-*.ts and call storeNative() here.
 */
export interface SessionDb { readonly __sessionDb: unique symbol }

/** Codes 0 success, 1 newer format, 2 SQLite error, 4 legacy migration failure. value holds format version or SQLite code. missing indicates an absent file. */
export interface StoreResult { code: number; value: number; message: string; missing: boolean }

interface OpenNative {
  SessionDb: abstract new () => SessionDb;
  storeOpen(path: string, upgrade: boolean, nowIso: string, values: string): SessionDb;
  storeOpenResult(db: SessionDb): StoreResult;
  storeUpgrade(db: SessionDb, nowIso: string): StoreResult;
  storeFormat(path: string): StoreResult;
  storeFormatVersion(db: SessionDb): StoreResult;
  storeNeedsTurnStartIndex(db: SessionDb): StoreResult;
  storeClose(db: SessionDb): boolean;
}

/** Convert a SQLite error result into a matching error with code ERR_SQLITE_ERROR, errcode and errstr. */
export function sqliteError(r: { value: number; message: string }): Error {
  const error = new Error(r.message) as Error & { code: string; errcode: number; errstr: string };
  error.code = 'ERR_SQLITE_ERROR';
  error.errcode = r.value;
  error.errstr = r.message;
  return error;
}

/** Binding modules receive the module with their own interface T. Name mismatches surface as TypeError at call time. */
export function storeNative<T>(): T & OpenNative {
  return checkpoints() as unknown as T & OpenNative;
}

export interface RuleViewState { readonly __ruleView: unique symbol }
export interface RuleViewConfig {
  home: string; win: boolean;
  homes: { id: string; root: string }[];
  places: { path: string; root: string; shape: string; tool: string; suffix: readonly string[] }[];
}
export type RuleViewAccounts = { id: string; accounts: string[] }[];
type ViewBlock = { text: string; engines: EngineId[] };
export type RuleViewRow = ViewBlock & { visible: boolean; hidden: EngineId[]; pieces: string[]; imported: boolean; /** text is left empty when it equals the input. */ same: boolean };
type Words = { text: string; via: string; scheduled: boolean; ai: boolean; message: boolean; delivery: boolean };
export interface MemoryTurnFacts {
  found: boolean; temporary: boolean; off: boolean; continuation: boolean; recovery: boolean; automatic: boolean;
  prompt: Words; merged: Words[]; steers: Words[]; first: boolean; branch: string;
}
export interface MemoryFacts {
  now: number; iso: string; at: string; uuid: string; session: string; temporary: boolean; project: string;
  registered: boolean; projects: { id: string; name: string }[]; turns: MemoryTurnFacts[]; engines: readonly string[];
  item: number; short: number; scope: number; title: number; bytes: number;
  patterns: { keys: string; secret: string; rrn: string; card: string; email: string; phones: string };
}
export interface MemoryNative {
  rvOpen(config: RuleViewConfig): RuleViewState;
  rvAllowed(state: RuleViewState, active: RuleViewAccounts, path: string): boolean;
  rvPaths(state: RuleViewState, active: RuleViewAccounts, paths: string[]): boolean[];
  rvText(state: RuleViewState, active: RuleViewAccounts, text: string): string | null | undefined;
  rvScope(state: RuleViewState, active: RuleViewAccounts, filter: boolean, revision: number, blocks: (ViewBlock & { meta: string })[], targets: string[], paths: string[], split: number, legacy: boolean, expected: number):
    { rows: RuleViewRow[]; revision: number; changed: boolean; allowed: boolean; first: number; picks: { index: number; part: number; keep: number }[] };
  cmRules(db: SessionDb, config: RuleViewConfig): boolean;
  cmRequest(db: SessionDb, active: RuleViewAccounts, facts: MemoryFacts, action: string): StoreResult;
}
