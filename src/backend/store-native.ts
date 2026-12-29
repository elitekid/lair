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
export interface RulePage { offset: number; end: number; total: number; next: number; body: Uint16Array }
export interface RuleRequestFacts {
  domain: 'rule' | 'project' | 'memory'; kind: string; session: string; turn: string; project: string;
  path: string; name: string; quoted: string; version: string; hasVersion: boolean; units: number;
  ai: boolean; page: boolean; offset: number; bytes: number; lengths: number[]; labels: { key: string; text: string }[];
  platform: number; locale: string; active: RuleViewAccounts; account: string; engine: string;
  reported: boolean; category: string; folder: string; closing: boolean; inside: boolean;
  names: readonly string[]; creatable: readonly string[]; specs: { engine: string; files: string[] }[];
}
export interface RuleIssue { key: string; code: number; call: string; at: string }
interface RuleWritePlan { domain: string; kind: string; path: string; real: string; name: string; version: string; busy: string; display: string; quoted: string }
export interface RuleReply extends RuleIssue {
  answer: string; offset: number; end: number; total: number; next: number; body: Uint16Array;
  items: string[]; itemKeys: string[]; itemCodes: number[]; itemCalls: string[]; itemAts: string[];
  present: boolean; names: string[]; kinds: string[]; notes: string[]; sizes: number[]; times: number[];
  dir: string; inside: string; resolved: string; closing: boolean;
  planDomain: string; planKind: string; planPath: string; planReal: string; planName: string;
  planVersion: string; planBusy: string; planDisplay: string; planQuoted: string; touched: boolean;
}
interface RuleStop { cancel(): void }
export interface CommonRulePaths {
  platform: number;
  engines: {
    name: string; walk: number; files: readonly string[]; first: boolean; fallback: readonly string[]; folders: readonly string[];
    rootOnly: readonly string[]; hasLimit: boolean; limit: number; hasHome: boolean; home: string;
    homeFiles: readonly string[]; homeFolders: readonly string[]; homeFirst: boolean;
  }[];
  active: RuleViewAccounts; homes: RuleViewConfig['homes']; links: RuleViewConfig['homes']; root: string; names: readonly string[];
  foreign: RuleViewConfig['homes'];
}
export interface CommonRuleFacts {
  mode: 'request' | 'text' | 'bump' | 'checked' | 'after'; filter: boolean; ai: boolean; closing: boolean;
  storage: string; at: string; engines: readonly string[]; item: number; scope: number; short: number; title: number;
  fileLimit: number; patterns: MemoryFacts['patterns']; turns: MemoryTurnFacts[];
  engine: string; found: boolean; sessionEngine: string; account: string; busy: boolean; linked: boolean;
}
interface RuleTextInput {
  engine: string; account: string; folder: string; origin: string; workspace: string; home: string; custom: boolean;
  worker: boolean; preview: boolean; ai: boolean; hasLinks: boolean; off: boolean;
  parts: { scope: string; index: number; project: boolean; root: string; text: string }[];
  base: string; memory: string; answer: string;
}
export interface CommonRuleChecked extends RuleIssue {
  found: boolean; real: string; version: string; marked: boolean; body: string; shared: boolean; replacement: string;
}
export interface MemoryNative {
  ruAdopt(settings: string, at: string, engines: readonly string[]): string;
  ruSavePlan(db: SessionDb, config: RuleViewConfig, paths: CommonRulePaths, facts: CommonRuleFacts, raw: string): StoreResult;
  ruLinkCheck(state: RuleViewState, flag: RuleStop, paths: CommonRulePaths, links: string[]): Promise<string>;
  ruTargetLists(state: RuleViewState, flag: RuleStop, paths: CommonRulePaths, filter: boolean): Promise<string>;
  ruText(state: RuleViewState, flag: RuleStop, paths: CommonRulePaths, input: RuleTextInput): Promise<string>;
  ruDelivered(base: string, context: string, after: string[], head: string, offset: number, bytes: number, forms: Uint16Array, lengths: number[]): RulePage & { text: string; answer: string };
  ruGlobal(state: RuleViewState, flag: RuleStop, paths: CommonRulePaths, input: { engine: string; home: string; custom: boolean; path: string; keep: string }): Promise<CommonRuleChecked>;
  PruvCancel: new () => RuleStop;
  rrPage(text: Uint16Array, head: string, offset: number, bytes: number, forms: Uint16Array, lengths: number[]): RulePage;
  rrRequest(state: RuleViewState, flag: RuleStop, facts: RuleRequestFacts, forms: Uint16Array, checked: string): Promise<RuleReply>;
  rrCommit(state: RuleViewState, flag: RuleStop, active: RuleViewAccounts, plan: RuleWritePlan, platform: number, uuid: string, text: string): Promise<RuleReply>;
  rvOpen(config: RuleViewConfig): RuleViewState;
  rvAllowed(state: RuleViewState, active: RuleViewAccounts, path: string): boolean;
  cmRules(db: SessionDb, config: RuleViewConfig): boolean;
  cmRequest(db: SessionDb, active: RuleViewAccounts, facts: MemoryFacts, action: string): StoreResult;
}
