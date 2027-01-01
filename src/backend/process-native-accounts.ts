interface AccountInput {
  text: string;
  values: Float64Array;
  models: string;
  checking: boolean;
  checked: number;
  attempted: number;
}

export interface ProcessDecisions {
  replaceAccounts(rows: AccountInput[]): void;
  upsertAccount(row: AccountInput): void;
  removeAccount(engine: string, account: string): void;
  replaceSettings(text: string, enabled: boolean, fallback: boolean): void;
  switchEnabled(): boolean;
  candidateBits(engine: string, account: string): number;
  candidates(engine: string, accounts: readonly string[], preferred: string, mode: number): number[];
  listedModel(engine: string, id: string, mode: number, text: string): number;
  readLimit(text: string, data: Float64Array, now: number, credit: boolean, mode: number): number;
  accountReset(engine: string, account: string, now: number): number;
  creditEngine(engine: string): boolean;
  accountSpend(engine: string, account: string, now: number): number;
  roleSingle(count: number, check: boolean, preferred: boolean): number;
  engineOrder(origin: string, names: readonly string[]): number[];
  scheduleOrder(overrideMode: number): number[];
  rateSnapshot(engine: string, model: string, now: number, text: string, data: Float64Array, models: string): Float64Array;
  rateGroups(text: string, fields: Float64Array, excluded: readonly string[]): Float64Array;
  pickSend(engine: string, account: string, model: string, effort: string, speed: string, now: number, interval: number): {
    account: string; fromName: string; toName: string; scope: string; scoped: boolean; switched: boolean; refresh: boolean;
  } | null | undefined;
  recovery(text: string, groups: number, history: readonly string[], quota: boolean, effort: string, speed: string, now: number):
    { group: number; account: string; action: number }[];
  schedule(first: string, text: string, fields: Float64Array, tier: boolean, pinned: boolean, now: number): {
    group: number; model: number; account: string; scope: string; reason: 0 | 1 | 2; reset: number;
    blocked: boolean; moved: boolean; switched: boolean; credit: boolean; refresh: number[];
    remedies: { group: number; account: string; code: number }[];
  } | null | undefined;
}

/** Native functions for accounts, models, limits and engine updates. */
export interface AccountsNative {
  ProcessDecisions: new (aliases: string, windows: string) => ProcessDecisions;
  providerResponse(bytes: Uint8Array, length: number, maximum: number): number;
  localSlots(names: readonly string[], positions: Float64Array): void;
  accountDictionary(bytes: Uint8Array, rows: number, codes: number, start: number, end: number): number | {
    names: string[]; counts: Float64Array;
  };
  CodexChildKeys: new () => { slots(fresh: readonly string[], data: Float64Array): number };
  providerModelError(rows: readonly string[]): number;
  viewTable(): number[];
  updateTable(): number[];
  updateRelease(owner: number, updateOwner: number): number;
  /** Per account, 1 indicates metered authentication and 2 indicates startup unavailable. Return an empty array if kinds and states differ in length. */
  startAccountFlagsBatch(engine: string, kinds: readonly string[], states: readonly string[]): number[];
  /** Model index lookup modes are 0 for direct or alias, 1 for capabilities, 2 for display and 3 for stored.
   * Ignore empty aliases and fallbacks. Return -1 if absent. */
  listedModelIndex(
    engine: string, id: string, ids: readonly string[], aliases: readonly string[],
    fallback: string, baseFallback: string, mode: 0 | 1 | 2 | 3,
  ): number;
  /** Return indices in query order from the same list. An empty fallback column disables all fallbacks.
   * Return an empty array for invalid query column lengths or modes. */
  listedModelIndices(
    engine: string, ids: readonly string[], aliases: readonly string[], queries: readonly string[],
    fallbacks: readonly string[], baseFallbacks: readonly string[], modes: Float64Array,
  ): number[];
  accountUseCounts(bytes: Uint8Array, rows: number, codes: number): number;
  sameModels(a: string, b: string, previous: number, count: number): boolean;
  /** In row order, remove, ignore, keep models, or keep models and version. */
  savedModelRows(keys: string[], values: unknown[], accounts: readonly string[]): (-1 | 0 | 1 | 2)[];
  forgottenModelKeys(keys: string[], account: string): number[];
}

/** Export names used to verify module composition. */
export const ACCOUNTS_NATIVE: readonly (keyof AccountsNative)[] = [
  'ProcessDecisions',
  'localSlots', 'CodexChildKeys', 'accountDictionary',
  'providerResponse', 'providerModelError', 'viewTable', 'updateTable',
  'updateRelease', 'startAccountFlagsBatch',
  'listedModelIndex',
  'listedModelIndices',
  'accountUseCounts', 'sameModels', 'savedModelRows', 'forgottenModelKeys',
];
